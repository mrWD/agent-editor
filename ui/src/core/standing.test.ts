import { describe, expect, it } from 'vitest';
import { FROM_PAGE, TO_PAGE } from './preview';
import { createPageTalk } from './standing';

/** A page that notes what it is asked. What it answers is said by the test. */
function fakePage() {
  const asked: { message: Record<string, unknown>; origin: string }[] = [];
  const page = {
    postMessage: (message: Record<string, unknown>, origin: string) => asked.push({ message, origin }),
  } as unknown as Window;
  return { page, asked };
}

const from = (page: Window, origin: string, data: unknown) =>
  ({ source: page, origin, data }) as unknown as MessageEvent;

describe('asking a page how it stands', () => {
  it('asks the page with a number of its own and takes the answer that carries it', async () => {
    const talk = createPageTalk();
    const { page, asked } = fakePage();
    const origin = 'http://127.0.0.1:5999';
    const waiting = talk.standingOf(page, origin, 50);
    expect(asked).toEqual([{ message: { source: TO_PAGE, type: 'standing', id: 1, wait: 50 }, origin }]);

    // An answer to another question, from another window, or from another address is not this one.
    talk.onMessage(from(page, origin, { source: FROM_PAGE, type: 'standing', id: 7, html: '<p>Other</p>' }));
    talk.onMessage(from(fakePage().page, origin, { source: FROM_PAGE, type: 'standing', id: 1, html: '<p>Other</p>' }));
    talk.onMessage(from(page, 'http://elsewhere.example', { source: FROM_PAGE, type: 'standing', id: 1, html: 'x' }));
    talk.onMessage(from(page, origin, { source: 'somebody', type: 'standing', id: 1, html: 'x' }));
    talk.onMessage(from(page, origin, null));
    talk.onMessage(
      from(page, origin, {
        source: FROM_PAGE,
        type: 'standing',
        id: 1,
        html: '<h1>Tea</h1>',
        places: [],
        path: '/tea',
      }),
    );
    expect(await waiting).toEqual({ html: '<h1>Tea</h1>', places: [], path: '/tea' });

    // The next question has the next number.
    void talk.standingOf(page, origin, 50);
    expect(asked[1]!.message.id).toBe(2);
    talk.forget();
  });

  it('gives nothing when the page does not answer in time, or when the view that asked is gone', async () => {
    const talk = createPageTalk();
    const { page } = fakePage();
    expect(await talk.heard(page, 'http://127.0.0.1:5999', 'ready', undefined, 10)).toBeNull();

    const waiting = talk.heard(page, 'http://127.0.0.1:5999', 'ready', undefined, 60_000);
    talk.forget();
    expect(await waiting).toBeNull();

    // A page that says it is there is heard whatever number it carries: nobody asked it by one.
    const ready = talk.heard(page, 'http://127.0.0.1:5999', 'ready', undefined, 60_000);
    talk.onMessage(from(page, 'http://127.0.0.1:5999', { source: FROM_PAGE, type: 'ready' }));
    expect(await ready).toEqual({ source: FROM_PAGE, type: 'ready' });
  });
});
