import { describe, expect, it } from 'vitest';
import {
  asSet,
  barOf,
  curlOf,
  fixRequestPrompt,
  foldedEarlier,
  isFailed,
  keepSame,
  mostAtOnce,
  MOST_ANSWER,
  readRequests,
  realOrigin,
  requestPath,
  requestUrl,
  screenSum,
  screenWords,
  servicesAsked,
  wholeSpan,
  type PageRequest,
} from './screen';

const asked = (path: string, start: number, took: number | null, over: Partial<PageRequest> = {}): PageRequest => ({
  method: 'GET',
  url: `http://localhost:8000${path}`,
  start,
  took,
  status: took === null ? null : 200,
  headers: [],
  body: '',
  answer: '',
  ...over,
});

describe('what a page asked its services for', () => {
  it('is read with care: a page nobody here wrote said it', () => {
    const read = readRequests([
      {
        method: 'post',
        url: 'http://localhost:8000/orders',
        start: 40,
        took: 12,
        status: 201,
        headers: [['X-A', '1'], ['bad']],
        body: '{}',
      },
      { method: 'GET', url: 'http://localhost:8000/first', start: 5, took: null, status: null },
      { method: 'GET', url: 'javascript:alert(1)', start: 1 },
      { method: 'G E T', url: 'http://x/', start: 1 },
      { method: 'GET', url: 'http://x/', start: -3 },
      'nonsense',
      null,
    ]);
    // In the order they were sent, and only what is a request.
    expect(read.map((one) => [one.method, requestPath(one), one.took, one.status])).toEqual([
      ['GET', '/first', null, null],
      ['POST', '/orders', 12, 201],
    ]);
    expect(read[1].headers).toEqual([['X-A', '1']]);
    expect(read.map((one) => one.answer)).toEqual(['', '']);
    // What a failed one was answered is kept, the start of it.
    const [failed] = readRequests([
      { method: 'PUT', url: 'http://localhost:8000/limits', start: 1, took: 4, status: 422, answer: 'x'.repeat(9000) },
    ]);
    expect(failed!.answer).toHaveLength(MOST_ANSWER);
    expect(readRequests('no list')).toEqual([]);
    expect(readRequests(Array.from({ length: 400 }, (_, n) => asked(`/${n}`, n, 1)))).toHaveLength(300);
  });

  it('says how long the screen took and how many requests were on their way at once', () => {
    const list = [asked('/a', 0, 100), asked('/b', 10, 50), asked('/c', 20, 300), asked('/d', 100, 10)];
    expect(mostAtOnce(list)).toBe(3);
    expect(wholeSpan(list)).toEqual({ from: 0, to: 320 });
    expect(screenWords(list)).toBe('4 requests in 320 ms, up to 3 at once');
    // One that ends as another begins was not on its way with it.
    expect(mostAtOnce([asked('/a', 0, 100), asked('/b', 100, 50)])).toBe(1);
    expect(screenWords([asked('/a', 0, 100), asked('/b', 100, 50)])).toBe('2 requests in 150 ms');
    expect(screenWords([asked('/a', 0, 1400), asked('/b', 5, null)])).toBe(
      '2 requests in 1.4 s, up to 2 at once, 1 still on its way',
    );
    expect(screenWords([])).toBe('The page has asked for nothing yet');
    // Under a heading that says "Requests", the count goes without its noun.
    expect(screenSum(list)).toBe('4 in 320 ms, up to 3 at once');
    expect(screenSum([asked('/a', 0, 1)])).toBe('1 in 1.0 ms');
    expect(screenSum([])).toBe('The page has asked for nothing yet');
    expect(mostAtOnce([])).toBe(0);
  });

  it('places each request on the line of the whole screen', () => {
    const span = { from: 100, to: 300 };
    expect(barOf(asked('/a', 100, 50), span)).toEqual({ left: 0, width: 25 });
    expect(barOf(asked('/b', 250, 50), span)).toEqual({ left: 75, width: 25 });
    // One that took no time is still a mark to see.
    expect(barOf(asked('/c', 200, 0), span).width).toBe(1);
  });

  it('tells the services apart, and knows the address of the page itself is the app', () => {
    const list = [
      asked('/a', 0, 1),
      asked('/b', 1, 1),
      asked('/session', 2, 1, { url: 'http://127.0.0.1:53000/api/session' }),
    ];
    expect(servicesAsked(list)).toEqual([
      { origin: 'http://localhost:8000', count: 2 },
      { origin: 'http://127.0.0.1:53000', count: 1 },
    ]);
    expect(realOrigin('http://127.0.0.1:53000', 'http://127.0.0.1:53000', 'localhost:5173')).toBe(
      'http://localhost:5173',
    );
    expect(realOrigin('http://localhost:8000', 'http://127.0.0.1:53000', 'localhost:5173')).toBe(
      'http://localhost:8000',
    );
    // The address of the app as it was typed may name a page of it.
    expect(realOrigin('http://127.0.0.1:53000', 'http://127.0.0.1:53000', 'http://localhost:5173/login?next=1')).toBe(
      'http://localhost:5173',
    );
  });

  it('becomes a set to send again: the requests of one service, the same one once', () => {
    const list = [
      asked('/orders?page=1', 0, 5, { headers: [['Authorization', 'Bearer k']] }),
      asked('/orders?page=1', 6, 5),
      asked('/orders', 7, 5, { method: 'POST', body: '{"sku":"tea"}' }),
      asked('/orders', 8, 5, { method: 'POST', body: '{"sku":"cup"}' }),
      asked('/elsewhere', 9, 5, { url: 'http://localhost:9000/elsewhere#top' }),
    ];
    expect(asSet(list, 'http://localhost:8000')).toEqual([
      { method: 'GET', path: '/orders?page=1', headers: [['Authorization', 'Bearer k']], body: '' },
      { method: 'POST', path: '/orders', headers: [], body: '{"sku":"tea"}' },
      { method: 'POST', path: '/orders', headers: [], body: '{"sku":"cup"}' },
    ]);
    expect(asSet(list, 'http://localhost:9000')).toEqual([
      { method: 'GET', path: '/elsewhere', headers: [], body: '' },
    ]);
  });

  it('tells a failed request from one that went, and folds away only what went well before the last ones', () => {
    expect(isFailed(asked('/a', 0, 5, { status: 422 }))).toBe(true);
    expect(isFailed(asked('/a', 0, 5, { status: 0 }))).toBe(true);
    expect(isFailed(asked('/a', 0, 5, { status: 304 }))).toBe(false);
    expect(isFailed(asked('/a', 0, null))).toBe(false);

    const ok = (n: number) => asked(`/${n}`, n, 1);
    const fourteen = Array.from({ length: 14 }, (_, n) => ok(n));
    expect(foldedEarlier(fourteen, 8)).toBe(6);
    // A short list is shown whole; folding two saves nothing.
    expect(foldedEarlier(fourteen.slice(0, 8), 8)).toBe(0);
    expect(foldedEarlier(fourteen.slice(0, 10), 8)).toBe(0);
    // A failed one, or one on its way, stays in view with all that came after it.
    const broken = [...fourteen];
    broken[4] = asked('/4', 4, 1, { status: 500 });
    expect(foldedEarlier(broken, 8)).toBe(4);
    broken[1] = asked('/1', 1, null);
    expect(foldedEarlier(broken, 8)).toBe(0);
  });

  it('becomes a curl command and a question for the agent, sent where the app really runs', () => {
    const relay = 'http://127.0.0.1:53000';
    const put = asked('/api/limits?x=1', 0, 84, {
      url: `${relay}/api/limits?x=1`,
      method: 'PUT',
      status: 422,
      headers: [['Content-Type', 'application/json']],
      body: `{"note":"it's five"}`,
      answer: '{"errors":{"perMinute":["is not a number"]}}',
    });
    expect(requestUrl(put, relay, 'localhost:5173/settings')).toBe('http://localhost:5173/api/limits?x=1');
    expect(curlOf(put, relay, 'localhost:5173')).toBe(
      [
        `curl -X PUT 'http://localhost:5173/api/limits?x=1' \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  --data-raw '{"note":"it'\\''s five"}'`,
      ].join('\n'),
    );
    // A plain reading is a plain curl.
    expect(curlOf(asked('/orders', 0, 1), null, null)).toBe(`curl 'http://localhost:8000/orders'`);

    expect(fixRequestPrompt(put, '/settings', 'http://localhost:5173/api/limits?x=1')).toBe(
      [
        'The page /settings of the app sent PUT http://localhost:5173/api/limits?x=1 and was answered 422.',
        '',
        'It was sent with this body:',
        '',
        `{"note":"it's five"}`,
        '',
        'The answer was:',
        '',
        '{"errors":{"perMinute":["is not a number"]}}',
        '',
        'Find out why it failed and fix it, then say what you changed.',
      ].join('\n'),
    );
    const lost = asked('/orders', 0, 3, { status: 0 });
    expect(fixRequestPrompt(lost, '/', 'http://localhost:8000/orders')).toBe(
      'The page / of the app sent GET http://localhost:8000/orders and got no answer.\n\nFind out why it failed and fix it, then say what you changed.',
    );
    // An answer as long as is kept is said to be the start of it.
    expect(fixRequestPrompt({ ...put, answer: 'x'.repeat(MOST_ANSWER) }, '/', 'u')).toContain(
      'The answer was (the start of it):',
    );
  });

  it('keeps what is as it was when the page says its list again, so what is drawn of it stays', () => {
    const before = [asked('/a', 0, 5), asked('/b', 2, null)];
    const same = [asked('/a', 0, 5), asked('/b', 2, null)];
    expect(keepSame(before, same)).toBe(before);
    const answered = [asked('/a', 0, 5), asked('/b', 2, 30), asked('/c', 9, null)];
    const kept = keepSame(before, answered);
    expect(kept).not.toBe(before);
    expect(kept[0]).toBe(before[0]);
    expect(kept[1]).toBe(answered[1]);
    expect(kept).toHaveLength(3);
    // Another header is another request.
    expect(keepSame(before, [asked('/a', 0, 5, { headers: [['X', '1']] }), before[1]!])[0]).not.toBe(before[0]);
    expect(keepSame(before, [])).toEqual([]);
  });
});
