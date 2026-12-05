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
};

const MOST = 300;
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
    });
  }
  return read.sort((a, b) => a.start - b.start);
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

/** "23 requests in 1.8 s, up to 6 at once": a screen as a whole. */
export function screenWords(list: PageRequest[]): string {
  if (list.length === 0) return 'The page has asked for nothing yet';
  const { from, to } = wholeSpan(list);
  const waiting = list.filter((one) => one.took === null).length;
  const many = `${list.length} ${list.length === 1 ? 'request' : 'requests'}`;
  const at = mostAtOnce(list);
  return `${many} in ${msWords(to - from)}${at > 1 ? `, up to ${at} at once` : ''}${waiting > 0 ? `, ${waiting} still on ${waiting === 1 ? 'its' : 'their'} way` : ''}`;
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
