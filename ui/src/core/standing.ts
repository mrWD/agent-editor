/**
 * Asking a page of a task how it stands. The page's script (the one the relay
 * of the Preview puts into every page) writes the page out when asked: its
 * HTML after its scripts ran, with where its elements were written. Every
 * view that reads a page as it stands asks here: the SEO check of the Preview
 * for the page in its frame and the same page of the base, and "AI search" in
 * Checks for a page it shows in a frame of its own.
 *
 * Nothing here listens by itself: whoever uses it hands over the messages its
 * window hears, and says when it is gone.
 */
import { FROM_PAGE, TO_PAGE } from './preview';
import { readStanding, type Standing } from './seo';

type Waiter = { from: Window; origin: string; type: string; id?: number; done: (data: unknown) => void };

export type PageTalk = {
  /** Takes a message the window heard. One that is not a page's answer to a question asked here is left alone. */
  onMessage: (event: MessageEvent) => void;
  /** Waits for a page to say something of one kind. `null` when it does not in time. */
  heard: (from: Window, origin: string, type: string, id: number | undefined, patience: number) => Promise<unknown>;
  /** Asks a page how it stands, once it has come to rest for `rest` ms. `null` when it does not answer. */
  standingOf: (page: Window, origin: string, rest: number) => Promise<Standing | null>;
  /** Tells everyone who still waits that nothing came: the view that asked is gone. */
  forget: () => void;
};

/** How long a page is given to answer beyond the rest it was asked to come to. */
const ANSWER = 4000;

export function createPageTalk(): PageTalk {
  const waiters = new Set<Waiter>();
  let asked = 0;

  const onMessage = (event: MessageEvent) => {
    const data = event.data as { source?: string; type?: string; id?: unknown } | null;
    if (!data || data.source !== FROM_PAGE) return;
    for (const waiter of [...waiters]) {
      // Only the page that was asked, at the address it was asked at, is heard.
      const mine = event.source === waiter.from && event.origin === waiter.origin && data.type === waiter.type;
      if (!mine || (waiter.id !== undefined && data.id !== waiter.id)) continue;
      waiters.delete(waiter);
      waiter.done(data);
    }
  };

  const heard: PageTalk['heard'] = (from, origin, type, id, patience) =>
    new Promise<unknown>((resolve) => {
      const waiter: Waiter = {
        from,
        origin,
        type,
        id,
        done: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
      };
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        resolve(null);
      }, patience);
      waiters.add(waiter);
    });

  const standingOf: PageTalk['standingOf'] = async (page, origin, rest) => {
    const id = ++asked;
    const answer = heard(page, origin, 'standing', id, rest + ANSWER);
    page.postMessage({ source: TO_PAGE, type: 'standing', id, wait: rest }, origin);
    return readStanding(await answer, id);
  };

  const forget = () => {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      waiter.done(null);
    }
  };

  return { onMessage, heard, standingOf, forget };
}
