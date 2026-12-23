import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go } from '../app/router';
import {
  countOf,
  PARTS,
  place,
  pointerOf,
  ringOf,
  type Box,
  type Part,
  type Placed,
  type Pointer,
  type TourStep,
} from '../core/tour';

/** How long a step waits for what it points at to be on screen, after going to its page. */
const WAIT_FOR_TARGET = 3000;

const boxOf = (element: Element): Box => {
  const rect = element.getBoundingClientRect();
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height };
};
const same = (a: Box | null, b: Box | null) =>
  a === b ||
  (a !== null && b !== null && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height);

/** The first element of a selector that is drawn: a view kept but hidden has the same parts as the one on screen. */
const shownOf = (selector: string): Element | null =>
  [...document.querySelectorAll(selector)].find((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }) ?? null;
const overlap = (a: DOMRect, b: Box) =>
  a.left < b.left + b.width && b.left < a.right && a.top < b.top + b.height && b.top < a.bottom;

/** A key pressed where something is typed or picked belongs to that field, not to the tour. */
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

const Check = () => (
  <svg class="tour-check" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3.5 8.5l3 3 6-7" />
  </svg>
);
/** The arrow of a button that goes on. */
export const TourArrow = () => (
  <svg class="tour-arrow" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8h10M9 4l4 4-4 4" />
  </svg>
);

/** The parts of the tour in one line: the one under way stands out, the ones behind it are ticked. */
export function TourParts(props: { current: Part | null; behind: readonly Part[] }): JSX.Element {
  return (
    <ol class="tour-parts" aria-label="Parts of the tour">
      <For each={PARTS}>
        {(part) => (
          <li
            classList={{ on: part === props.current, done: props.behind.includes(part) }}
            aria-current={part === props.current ? 'step' : undefined}
          >
            <Show when={props.behind.includes(part)}>
              <Check />
            </Show>
            {part}
          </li>
        )}
      </For>
    </ol>
  );
}

/** The line at the foot of the window that says which keys the tour or the setup answers to. */
export function TourKeys(props: {
  keys: [string, string][];
  what: string;
  again: string;
  aside?: boolean;
  ref?: (line: HTMLElement) => void;
}): JSX.Element {
  return (
    <p class="tour-keys" classList={{ aside: props.aside === true }} ref={(line) => props.ref?.(line)}>
      <span>{props.what}</span>
      <For each={props.keys}>
        {([key, does]) => (
          <span>
            <kbd>{key}</kbd> {does}
          </span>
        )}
      </For>
      <span>{props.again}</span>
    </p>
  );
}

/**
 * A tour of hints over the interface as it is: each step rings one thing on
 * screen and says what it is, with "Back" and "Next", the arrow keys, and a
 * count within its part of the tour. Nothing else can be pressed meanwhile,
 * except the ringed thing itself where the step says so. `onDone` is called
 * when the last step is left, `onSkip` when the tour is skipped.
 */
export function Tour(props: {
  steps: TourStep[];
  lastLabel: string;
  onDone: () => void;
  onSkip: () => void;
}): JSX.Element {
  const [at, setAt] = createSignal(0);
  const [box, setBox] = createSignal<Box | null>(null);
  const [hole, setHole] = createSignal<Box | null>(null);
  const [placed, setPlaced] = createSignal<Placed>({ top: 0, left: 0, side: 'middle' });
  const [point, setPoint] = createSignal<Pointer | null>(null);
  const [shown, setShown] = createSignal(false);
  /** The line of keys gives way where it would stand over the card or the ring. */
  const [keysAside, setKeysAside] = createSignal(false);
  let card: HTMLElement | undefined;
  let keys: HTMLElement | undefined;
  let target: Element | null = null;
  let around: Element | null = null;
  let waiting: ReturnType<typeof setInterval> | undefined;

  const step = () => props.steps[Math.min(at(), props.steps.length - 1)]!;
  const count = () => countOf(props.steps, Math.min(at(), props.steps.length - 1));
  const last = () => at() >= props.steps.length - 1;
  const next = () => (last() ? props.onDone() : setAt(at() + 1));
  const back = () => setAt(Math.max(0, at() - 1));
  const free = () => step().press === true || step().use === true || Boolean(step().hole);

  /** Puts the ring, the free part around it and the card where they are right now. */
  const measure = () => {
    // The page drew the thing anew (a list was read again): the ring goes to the new one.
    if (target && !target.isConnected) target = shownOf(step().target);
    if (around && !around.isConnected && step().hole) around = shownOf(step().hole!);
    const now = target && target.isConnected ? boxOf(target) : null;
    if (!same(now, box())) setBox(now);
    const wider = around && around.isConnected ? boxOf(around) : now;
    if (!same(wider, hole())) setHole(wider);
    if (!card) return;
    const view = { width: window.innerWidth, height: window.innerHeight };
    const size = { width: card.offsetWidth, height: card.offsetHeight };
    // The card stands clear of the whole free part, not only of the ring, so it hides nothing usable.
    const clear = wider ? ringOf(wider) : null;
    const where = place(clear, size, view);
    // Above or below a wider free part, the card still stands across from the ring itself.
    if (now && wider !== now && (where.side === 'below' || where.side === 'above')) {
      const middle = now.left + now.width / 2 - size.width / 2;
      where.left = Math.round(Math.min(Math.max(middle, 8), Math.max(8, view.width - size.width - 8)));
    }
    if (where.top !== placed().top || where.left !== placed().left || where.side !== placed().side) setPlaced(where);
    const pointer = pointerOf(now ? ringOf(now) : null, where, size);
    if (pointer?.side !== point()?.side || pointer?.offset !== point()?.offset) setPoint(pointer);
    if (keys) {
      const line = keys.getBoundingClientRect();
      const cardBox = { top: where.top, left: where.left, width: size.width, height: size.height };
      const aside = overlap(line, cardBox) || (now !== null && overlap(line, ringOf(now)));
      if (aside !== keysAside()) setKeysAside(aside);
    }
  };

  /** Pressing the ringed thing is the way on, where the step says it may be pressed. */
  const pressed = (event: MouseEvent) => {
    if (step().press && target && event.target instanceof Node && target.contains(event.target)) {
      // The press does what it does (a link goes to its page); the tour only moves on.
      queueMicrotask(next);
    }
  };

  createEffect(
    on(at, () => {
      clearInterval(waiting);
      target = null;
      around = null;
      setShown(false);
      const wanted = step();
      // Until the page of the step is drawn, what is on screen is the page before it, which may have the same parts.
      let arrived = true;
      if (wanted.route && location.hash !== wanted.route) {
        arrived = false;
        window.addEventListener('hashchange', () => (arrived = true), { once: true });
        go(wanted.route);
      }
      const since = Date.now();
      const look = () => {
        if (!arrived && Date.now() - since < WAIT_FOR_TARGET) return;
        target = shownOf(wanted.target);
        // A thing that is not there after a while is talked about without a ring, in the middle.
        if (!target && Date.now() - since < WAIT_FOR_TARGET) return;
        clearInterval(waiting);
        around = wanted.hole ? shownOf(wanted.hole) : null;
        target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        setShown(true);
        measure();
        requestAnimationFrame(() => {
          measure();
          // Someone already typing in what the hint lets them use keeps the keyboard there.
          const focused = document.activeElement;
          if (free() && focused && (target?.contains(focused) || around?.contains(focused))) return;
          card?.querySelector<HTMLElement>('[data-tour-next]')?.focus();
        });
      };
      waiting = setInterval(look, 60);
      look();
    }),
  );

  onMount(() => {
    // The page under the tour moves by itself (lists load, the window is resized): the ring follows.
    const follow = setInterval(measure, 200);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    document.addEventListener('click', pressed, true);
    // A press on a shade leaves the keyboard on nothing at all: Escape, Tab and the arrows still mean the tour.
    const outside = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !card || card.contains(event.target as Node)) return;
      onKeyDown(event);
    };
    document.addEventListener('keydown', outside);
    onCleanup(() => {
      clearInterval(follow);
      clearInterval(waiting);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      document.removeEventListener('click', pressed, true);
      document.removeEventListener('keydown', outside);
    });
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      props.onSkip();
      return;
    }
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && plain && !typing(event.target)) {
      event.preventDefault();
      if (event.key === 'ArrowRight') next();
      else back();
      return;
    }
    if (event.key !== 'Tab' || !card) return;
    const focused = document.activeElement;
    // Where the ringed thing may be used, Tab may go through it, as anywhere on a page.
    if (free() && focused && (target?.contains(focused) || around?.contains(focused))) return;
    // Otherwise the keyboard stays on the card: what is under the tour cannot be reached while it is up.
    const inside = [...card.querySelectorAll<HTMLElement>('button')];
    const [first, final] = [inside[0], inside[inside.length - 1]];
    if (!first || !final) return;
    if (event.shiftKey && (focused === first || !card.contains(focused))) {
      event.preventDefault();
      final.focus();
    } else if (!event.shiftKey && (focused === final || !card.contains(focused))) {
      event.preventDefault();
      first.focus();
    }
  };

  /** The four sides around the free part, which take every press that is not meant for it. */
  const shades = () => {
    const free = hole() ? ringOf(hole()!) : null;
    if (!free) return [{ top: '0', left: '0', width: '100%', height: '100%' }];
    const px = (value: number) => `${Math.max(0, value)}px`;
    const bottom = free.top + free.height;
    return [
      { top: '0', left: '0', width: '100%', height: px(free.top) },
      { top: px(bottom), left: '0', width: '100%', height: `calc(100% - ${px(bottom)})` },
      { top: px(free.top), left: '0', width: px(free.left), height: px(free.height) },
      {
        top: px(free.top),
        left: px(free.left + free.width),
        width: `calc(100% - ${px(free.left + free.width)})`,
        height: px(free.height),
      },
    ];
  };

  const label = () => (count().part ? `${count().part}: hint ${count().index} of ${count().of}` : 'Tour: last hint');

  return (
    <div class="tour" classList={{ shown: shown() }}>
      <For each={shades()}>{(shade) => <div class="tour-shade" style={shade} />}</For>
      <Show when={box()}>
        {(found) => {
          const ring = () => ringOf(found());
          return (
            <>
              <div
                class="tour-ring"
                classList={{ press: free() }}
                style={{
                  top: `${ring().top}px`,
                  left: `${ring().left}px`,
                  width: `${ring().width}px`,
                  height: `${ring().height}px`,
                }}
              />
              <Show when={step().badge}>
                {(badge) => {
                  // Beside the ring while the window has room there; under it at the window's edge.
                  const under = () => ring().left + ring().width + 96 > window.innerWidth;
                  return (
                    <span
                      class="tour-badge"
                      classList={{ under: under() }}
                      aria-hidden="true"
                      style={
                        under()
                          ? { top: `${ring().top + ring().height + 6}px`, left: `${ring().left + ring().width / 2}px` }
                          : { top: `${ring().top + ring().height / 2}px`, left: `${ring().left + ring().width + 8}px` }
                      }
                    >
                      {badge()}
                    </span>
                  );
                }}
              </Show>
            </>
          );
        }}
      </Show>
      <section
        class="tour-card"
        role="dialog"
        aria-label={label()}
        ref={card}
        style={{ top: `${placed().top}px`, left: `${placed().left}px` }}
        onKeyDown={onKeyDown}
      >
        <Show when={point()}>
          {(pointer) => (
            <span
              class={`tour-point at-${pointer().side}`}
              aria-hidden="true"
              style={
                pointer().side === 'top' || pointer().side === 'bottom'
                  ? { left: `${pointer().offset}px` }
                  : { top: `${pointer().offset}px` }
              }
            />
          )}
        </Show>
        <header class="tour-head">
          <TourParts current={count().part} behind={count().behind} />
          {/* Said to a screen reader by the card's own name; here it is for the eye. */}
          <span class="fine tour-count" aria-hidden="true">
            {count().part ? `${count().index} of ${count().of}` : 'Last hint'}
          </span>
        </header>
        <h2 class="tour-title">{step().title}</h2>
        <p>{step().text}</p>
        <Show when={step().lines?.length}>
          <ul class="tour-lines">
            <For each={step().lines}>{(line) => <li>{line}</li>}</For>
          </ul>
        </Show>
        <Show when={step().note}>
          <p class="fine tour-note">{step().note}</p>
        </Show>
        <footer class="tour-foot">
          <Show when={count().part}>
            <button type="button" class="btn small ghost" onClick={() => props.onSkip()}>
              Skip the tour
            </button>
            <span class="tour-dots" role="img" aria-label={`Hint ${count().index} of ${count().of}`}>
              <For each={Array.from({ length: count().of }, (_, index) => index + 1)}>
                {(index) => <span classList={{ on: index === count().index }} />}
              </For>
            </span>
          </Show>
          <span class="grow" />
          <Show when={at() > 0}>
            <button type="button" class="btn small" onClick={back}>
              Back
            </button>
          </Show>
          <button type="button" class="btn small primary" data-tour-next onClick={next}>
            {last() ? props.lastLabel : 'Next'}
            <Show when={!last() || count().part}>
              <TourArrow />
            </Show>
          </button>
        </footer>
      </section>
      <TourKeys
        ref={(line) => (keys = line)}
        aside={keysAside()}
        what="Tour of Agent Editor"
        keys={[last() && !count().part ? ['↵', 'start using it'] : ['→', 'next'], ['←', 'back'], ['Esc', 'skip']]}
        again="Settings plays it again"
      />
    </div>
  );
}

/**
 * The card of a part of the tour that waits for something to happen first,
 * such as an agent's first turn. It dims nothing and takes no keys: the
 * interface stays the user's while it waits.
 */
export function TourWaiting(props: {
  part: Part;
  behind: readonly Part[];
  title: string;
  text: string;
  skipPart: string;
  onSkipPart: () => void;
  onSkip: () => void;
}): JSX.Element {
  return (
    // Not a dialog: it holds nothing up and takes no keys, so it is a part of the page with a name of its own.
    <section class="tour-card tour-waiting" role="region" aria-label={`${props.part}: ${props.title}`}>
      <header class="tour-head">
        <TourParts current={props.part} behind={props.behind} />
        <span class="fine tour-count tour-working" aria-hidden="true">
          Waiting
        </span>
      </header>
      <h2 class="tour-title">{props.title}</h2>
      <p>{props.text}</p>
      <footer class="tour-foot">
        <button type="button" class="btn small ghost" onClick={() => props.onSkip()}>
          Skip the tour
        </button>
        <span class="grow" />
        <button type="button" class="btn small" onClick={() => props.onSkipPart()}>
          {props.skipPart}
        </button>
      </footer>
    </section>
  );
}
