/**
 * What a page in the Preview asked its services for: the requests the page
 * script noted, read with care (they come from a page nobody here wrote),
 * and the words and shapes made of them. Nothing here asks the core.
 */
import type { ApiRequest } from './api';
import { msWords } from './api';

/** One request a page made with `fetch` or `XMLHttpRequest`. Times in milliseconds since the page loaded. */
export type PageRequest = {
  method: string;
  url: string;
  start: number;
  /** How long it took. `null` while it is still on its way. */
  took: number | null;
  /** What it was answered. `null` while on its way, 0 when it got no answer. */
  status: number | null;
  headers: [string, string][];
  body: string;
  /** What a request that failed was answered, as text: the start of it. Empty for one that went well. */
  answer: string;
};

const MOST = 300;
/** How much of the answer to a failed request is kept: the page keeps as much, and no more is read. */
export const MOST_ANSWER = 4096;
const text = (value: unknown, most: number) => (typeof value === 'string' ? value.slice(0, most) : '');
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/** Reads what a page said it asked for. What does not look like a request is left out. */
export function readRequests(given: unknown): PageRequest[] {
  if (!Array.isArray(given)) return [];
  const read: PageRequest[] = [];
  for (const one of given.slice(0, MOST)) {
    if (!one || typeof one !== 'object') continue;
    const raw = one as Record<string, unknown>;
    const [method, url, start] = [text(raw.method, 12).toUpperCase(), text(raw.url, 4096), count(raw.start)];
    if (!/^[A-Z]+$/.test(method) || !/^https?:\/\//.test(url) || start === null) continue;
    const headers: [string, string][] = [];
    for (const pair of Array.isArray(raw.headers) ? raw.headers.slice(0, 40) : []) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string')
        headers.push([pair[0].slice(0, 200), pair[1].slice(0, 4096)]);
    }
    read.push({
      method,
      url,
      start,
      took: count(raw.took),
      status: count(raw.status),
      headers,
      body: text(raw.body, 64 * 1024),
      answer: text(raw.answer, MOST_ANSWER),
    });
  }
  return read.sort((a, b) => a.start - b.start);
}

const sameRequest = (a: PageRequest, b: PageRequest) =>
  a.method === b.method &&
  a.url === b.url &&
  a.start === b.start &&
  a.took === b.took &&
  a.status === b.status &&
  a.body === b.body &&
  a.answer === b.answer &&
  a.headers.length === b.headers.length &&
  a.headers.every(([name, value], at) => b.headers[at]?.[0] === name && b.headers[at]?.[1] === value);

/**
 * The list a page said now, with each request that is as it was given back as the same thing:
 * what is drawn of it, and a button pressed in it, stays. The list itself when nothing changed.
 */
export function keepSame(before: PageRequest[], now: PageRequest[]): PageRequest[] {
  let changed = before.length !== now.length;
  const merged = now.map((one, at) => {
    const old = before[at];
    if (old && sameRequest(old, one)) return old;
    changed = true;
    return one;
  });
  return changed ? merged : before;
}

const originOf = (url: string) => /^https?:\/\/[^/]+/.exec(url)?.[0] ?? '';
const pathOf = (url: string) => url.slice(originOf(url).length).split('#')[0] || '/';

/** The services a page asked, each with how many requests went there: the most asked first. */
export function servicesAsked(list: PageRequest[]): { origin: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const one of list) counts.set(originOf(one.url), (counts.get(originOf(one.url)) ?? 0) + 1);
  return [...counts].map(([origin, count]) => ({ origin, count })).sort((a, b) => b.count - a.count);
}

/**
 * Where a service really is. A request to the address the page itself came from went through
 * the relay of the Preview: it is the app's own, at the address the app runs at.
 */
export function realOrigin(origin: string, relay: string | null, app: string | null): string {
  if (!relay || !app || origin !== relay) return origin;
  // The address of the app as it was typed may name a page too: only where it runs is wanted.
  return `http://${app.replace(/^https?:\/\//, '').split(/[/?#]/)[0]}`;
}

/** How many requests were on their way at the same time, at most. One still on its way counts to the end. */
export function mostAtOnce(list: PageRequest[]): number {
  const end = Math.max(0, ...list.map((one) => one.start + (one.took ?? 0)));
  const marks: [number, number][] = [];
  for (const one of list) marks.push([one.start, 1], [one.took === null ? end + 1 : one.start + one.took, -1]);
  // Where one ends as another begins, the end comes first: they were not on their way together.
  marks.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let [now, most] = [0, 0];
  for (const [, step] of marks) {
    now += step;
    most = Math.max(most, now);
  }
  return most;
}

/** From the first request sent to the last one answered. */
export function wholeSpan(list: PageRequest[]): { from: number; to: number } {
  if (list.length === 0) return { from: 0, to: 0 };
  const from = Math.min(...list.map((one) => one.start));
  return { from, to: Math.max(from, ...list.map((one) => one.start + (one.took ?? 0))) };
}

/** Whether a request failed: it got no answer, or an answer that says it did not go. */
export const isFailed = (one: PageRequest) => one.status === 0 || (one.status ?? 0) >= 400;

/** "in 1.8 s, up to 6 at once": how long the requests of a screen took, from the first sent to the last answered. */
function spanWords(list: PageRequest[]): string {
  const { from, to } = wholeSpan(list);
  const waiting = list.filter((one) => one.took === null).length;
  const at = mostAtOnce(list);
  return `in ${msWords(to - from)}${at > 1 ? `, up to ${at} at once` : ''}${waiting > 0 ? `, ${waiting} still on ${waiting === 1 ? 'its' : 'their'} way` : ''}`;
}

/** "23 in 1.8 s, up to 6 at once": a screen as a whole, under a heading that says what is counted. */
export function screenSum(list: PageRequest[]): string {
  return list.length === 0 ? 'The page has asked for nothing yet' : `${list.length} ${spanWords(list)}`;
}

/** "23 requests in 1.8 s, up to 6 at once": a screen as a whole, said by itself. */
export function screenWords(list: PageRequest[]): string {
  if (list.length === 0) return screenSum(list);
  return `${list.length} ${list.length === 1 ? 'request' : 'requests'} ${spanWords(list)}`;
}

/**
 * How many of the first requests a long list folds away: those that went well before the last
 * `room`. One that failed or is still on its way is never folded, nor anything after it.
 */
export function foldedEarlier(list: PageRequest[], room: number): number {
  let folded = 0;
  while (folded < list.length - room) {
    const one = list[folded]!;
    if (one.took === null || isFailed(one)) break;
    folded += 1;
  }
  // Folding one or two saves nothing: the line that says so takes their room.
  return folded >= 3 ? folded : 0;
}

/** Where a request stands on the line of the whole screen, in percent: for a bar of a waterfall. */
export function barOf(one: PageRequest, span: { from: number; to: number }): { left: number; width: number } {
  const whole = Math.max(1, span.to - span.from);
  const left = ((one.start - span.from) / whole) * 100;
  return {
    left: Math.min(99, Math.max(0, left)),
    width: Math.max(1, Math.min(100 - left, ((one.took ?? 0) / whole) * 100)),
  };
}

/** What a request is called in a list: its path, without the address of its service. */
export const requestPath = (one: PageRequest) => pathOf(one.url);

/** Where a request really went: through the relay is to the app itself, at the address it runs at. */
export function requestUrl(one: PageRequest, relay: string | null, app: string | null): string {
  return realOrigin(originOf(one.url), relay, app) + pathOf(one.url);
}

/** A word for a shell, in single quotes: a quote inside is closed, escaped and opened again. */
const quoted = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`;

/** The request as a curl command, to send it again from a terminal the way the page sent it. */
export function curlOf(one: PageRequest, relay: string | null, app: string | null): string {
  const parts = [`curl${one.method === 'GET' ? '' : ` -X ${one.method}`} ${quoted(requestUrl(one, relay, app))}`];
  for (const [name, value] of one.headers) parts.push(`-H ${quoted(`${name}: ${value}`)}`);
  if (one.body !== '') parts.push(`--data-raw ${quoted(one.body)}`);
  return parts.join(' \\\n  ');
}

/** What an agent is asked when a request of the page failed: what was sent, what came back, and to fix it. */
export function fixRequestPrompt(one: PageRequest, page: string, url: string): string {
  const what = one.status === 0 ? 'got no answer' : `was answered ${one.status}`;
  const lines = [`The page ${page} of the app sent ${one.method} ${url} and ${what}.`];
  if (one.body !== '') lines.push('', 'It was sent with this body:', '', one.body);
  if (one.answer !== '') {
    const cut = one.answer.length >= MOST_ANSWER ? ' (the start of it)' : '';
    lines.push('', `The answer was${cut}:`, '', one.answer);
  }
  lines.push('', 'Find out why it failed and fix it, then say what you changed.');
  return lines.join('\n');
}

/**
 * The requests of one service as a set to send again: the same request once, in the order the
 * page first made it.
 */
export function asSet(list: PageRequest[], origin: string): ApiRequest[] {
  const kept: ApiRequest[] = [];
  const seen = new Set<string>();
  for (const one of list) {
    if (originOf(one.url) !== origin) continue;
    const path = pathOf(one.url);
    const key = `${one.method} ${path}\n${one.body}`;
    if (seen.has(key) || !path.startsWith('/') || /\s/.test(path)) continue;
    seen.add(key);
    kept.push({ method: one.method, path, headers: one.headers, body: one.body });
  }
  return kept;
}
