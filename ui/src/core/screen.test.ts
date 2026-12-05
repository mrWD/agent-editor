import { describe, expect, it } from 'vitest';
import {
  asSet,
  barOf,
  mostAtOnce,
  readRequests,
  realOrigin,
  requestPath,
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
});
