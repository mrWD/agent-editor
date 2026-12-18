/**
 * The plain logic of the speed measurement in the Preview: reading what the
 * core measured of a page, and putting it into words for the user, for the
 * agent and for a new task. The core does the measuring and the judging (see
 * `vitals` there); nothing here touches the screen or the core, so all of it
 * is tested as is.
 */
import { canOpen, readElement, sourcePath, type PickedElement } from './preview';
import { CHECKED_BY_EDITOR, lineOf, type VitalsAsk } from './sitelines';

export type MetricId = 'lcp' | 'cls' | 'tbt' | 'fcp' | 'ttfb';
/** In the order they are shown: the three that are marked on the frames first. */
export const METRICS: readonly MetricId[] = ['lcp', 'cls', 'tbt', 'fcp', 'ttfb'];
/** The three that stand at the head of a frame. */
export const MARKED: readonly MetricId[] = ['lcp', 'cls', 'tbt'];

export type ProfileId = 'mobile' | 'desktop';
export type Rating = 'good' | 'needs' | 'poor';

/** One number over several loads. */
export type Spread = { values: number[]; median: number; min: number; max: number; steady: boolean };

/** How the task stands against the base in one number, as the core judged it. */
export type Against = {
  /** By how many percent of the base the task is worse (above zero) or better. `null` when the base had none of it. */
  change: number | null;
  verdict: 'worse' | 'better' | 'same';
  /** Worse than the base by more than is allowed. */
  over: boolean;
  doubt: 'unsteady' | 'overlap' | null;
};

export type Measured = Spread & { rating: Rating; base: Spread | null; against: Against | null };

/** An element of the measured page, as the measuring script described it. */
export type SpeedElement = {
  tag: string;
  id: string | null;
  classes: string[];
  text: string;
  width: number;
  height: number;
  /** How it is found again in the frames. `null` for one that had left the page by the end of the load. */
  selector: string | null;
};

export type Largest = {
  time: number;
  /** The address of the picture, when the largest thing is one. */
  url: string;
  element: SpeedElement | null;
  /** In how many of the loads it was this same element. */
  same: number;
  of: number;
};

export type Shifted = {
  element: SpeedElement | null;
  sum: number;
  times: number;
  /** How far it went in its largest move, in pixels: to the right and down. */
  moved: [number, number];
};

export type Weight = { requests: number; bytes: number; kinds: { kind: string; requests: number; bytes: number }[] };

export type CauseItem = {
  name: string;
  selector: string | null;
  bytes: number | null;
  against: 'new' | 'before' | null;
};

/** One of the usual reasons a page is slow or moves, with the things it is about. */
export type Cause = { kind: string; text: string; items: CauseItem[]; more: number };

export type SpeedBase = {
  state: 'none' | 'compared' | 'silent' | 'refused';
  address: string;
  note: string | null;
  from: 'here' | 'api' | null;
  weight: Weight | null;
  largest: Largest | null;
};

export type Profile = { id: ProfileId; name: string; says: string };

/** What one measurement of a page came to. */
export type SpeedResult = {
  path: string;
  profile: Profile;
  browser: string;
  at: number;
  asked: number;
  loads: number;
  stopped: boolean;
  /** Why the loads ended before they were all made. */
  broke: string | null;
  /** By how many percent the task may be worse than the base. */
  percent: number;
  /** How long a page must be quiet for its load to be over, and when a load is ended anyway. Milliseconds. */
  quiet: number;
  limit: number;
  metrics: Record<MetricId, Measured | null>;
  largest: Largest | null;
  shifted: Shifted[];
  tasks: { count: number; longest: { start: number; duration: number }[] } | null;
  weight: Weight | null;
  causes: Cause[];
  /** What the base does and the task does not. */
  fixed: Cause[];
  notes: string[];
  base: SpeedBase;
};

/** What a measurement that runs is doing. */
export type Going = {
  profile: ProfileId;
  done: number;
  of: number;
  base: boolean;
  /** A load that is not counted. */
  warming: boolean;
  load: number;
  loads: number;
};

/** What the core knows before anything is measured, and what the last measurements came to. */
export type SpeedKnown = {
  browser: string | null;
  needs: string | null;
  base: string;
  baseFrom: 'here' | 'api' | null;
  percent: number;
  loads: { usual: number; fewest: number; most: number };
  profiles: Profile[];
  going: Going | null;
  /** Why the last measurement gave nothing. */
  problem: string | null;
  last: Record<ProfileId, SpeedResult | null>;
};

const text = (value: unknown, most = 4000) => (typeof value === 'string' ? value.slice(0, most) : '');
const textOrNull = (value: unknown, most = 4000) => (typeof value === 'string' && value ? value.slice(0, most) : null);
const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const count = (value: unknown) => Math.max(0, Math.round(number(value)));
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : null);
const profileId = (value: unknown): ProfileId => (value === 'desktop' ? 'desktop' : 'mobile');

function readSpread(raw: unknown): Spread | null {
  const data = record(raw);
  if (!data || typeof data.median !== 'number') return null;
  return {
    values: list(data.values).flatMap((one) => (typeof one === 'number' ? [one] : [])),
    median: number(data.median),
    min: number(data.min),
    max: number(data.max),
    steady: data.steady !== false,
  };
}

function readMeasured(raw: unknown): Measured | null {
  const spread = readSpread(raw);
  const data = record(raw);
  if (!spread || !data) return null;
  const against = record(data.against);
  const base = readSpread(data.base);
  return {
    ...spread,
    rating: data.rating === 'poor' ? 'poor' : data.rating === 'needs' ? 'needs' : 'good',
    base,
    against:
      against && base
        ? {
            change: typeof against.change === 'number' ? against.change : null,
            verdict: against.verdict === 'worse' ? 'worse' : against.verdict === 'better' ? 'better' : 'same',
            over: against.over === true,
            doubt: against.doubt === 'unsteady' || against.doubt === 'overlap' ? against.doubt : null,
          }
        : null,
  };
}

function readSpeedElement(raw: unknown): SpeedElement | null {
  const data = record(raw);
  if (!data || !text(data.tag)) return null;
  return {
    tag: text(data.tag, 40).toLowerCase(),
    id: textOrNull(data.id, 120),
    classes: list(data.classes)
      .flatMap((one) => (typeof one === 'string' ? [one.slice(0, 80)] : []))
      .slice(0, 3),
    text: text(data.text, 120),
    width: count(data.width),
    height: count(data.height),
    selector: textOrNull(data.selector, 600),
  };
}

function readLargest(raw: unknown): Largest | null {
  const data = record(raw);
  if (!data) return null;
  return {
    time: number(data.time),
    url: text(data.url, 600),
    element: readSpeedElement(data.element),
    same: count(data.same),
    of: count(data.of),
  };
}

function readWeight(raw: unknown): Weight | null {
  const data = record(raw);
  if (!data) return null;
  return {
    requests: count(data.requests),
    bytes: count(data.bytes),
    kinds: list(data.kinds).flatMap((one) => {
      const kind = record(one);
      return kind && text(kind.kind)
        ? [{ kind: text(kind.kind, 20), requests: count(kind.requests), bytes: count(kind.bytes) }]
        : [];
    }),
  };
}

function readCauses(raw: unknown): Cause[] {
  return list(raw).flatMap((one) => {
    const data = record(one);
    if (!data || !text(data.kind) || !text(data.text)) return [];
    return [
      {
        kind: text(data.kind, 60),
        text: text(data.text),
        more: count(data.more),
        items: list(data.items).flatMap((each) => {
          const item = record(each);
          if (!item || !text(item.name)) return [];
          return [
            {
              name: text(item.name, 2000),
              selector: textOrNull(item.selector, 600),
              bytes: typeof item.bytes === 'number' ? count(item.bytes) : null,
              against: item.against === 'new' || item.against === 'before' ? item.against : null,
            } satisfies CauseItem,
          ];
        }),
      },
    ];
  });
}

function readProfile(raw: unknown): Profile {
  const data = record(raw) ?? {};
  const id = profileId(data.id);
  return { id, name: text(data.name, 40) || (id === 'mobile' ? 'Mobile' : 'Desktop'), says: text(data.says, 400) };
}

/** Makes what the core answered into something that can be shown. `null` when it is not a measurement of a page. */
export function readSpeed(raw: unknown): SpeedResult | null {
  const data = record(raw);
  if (!data || !text(data.path).startsWith('/')) return null;
  const metrics = record(data.metrics) ?? {};
  const base = record(data.base) ?? {};
  const tasks = record(data.tasks);
  const states = ['compared', 'silent', 'refused'] as const;
  return {
    path: text(data.path),
    profile: readProfile(data.profile),
    browser: text(data.browser, 60) || 'the browser',
    at: number(data.at),
    asked: count(data.asked),
    loads: count(data.loads),
    stopped: data.stopped === true,
    broke: textOrNull(data.broke),
    percent: number(data.percent),
    quiet: count(data.quiet),
    limit: count(data.limit),
    metrics: Object.fromEntries(METRICS.map((id) => [id, readMeasured(metrics[id])])) as SpeedResult['metrics'],
    largest: readLargest(data.largest),
    shifted: list(data.shifted).flatMap((one) => {
      const shifted = record(one);
      if (!shifted) return [];
      const moved = list(shifted.moved);
      return [
        {
          element: readSpeedElement(shifted.element),
          sum: number(shifted.sum),
          times: count(shifted.times),
          moved: [Math.round(number(moved[0])), Math.round(number(moved[1]))] as [number, number],
        },
      ];
    }),
    tasks: tasks
      ? {
          count: count(tasks.count),
          longest: list(tasks.longest).flatMap((one) => {
            const task = record(one);
            return task ? [{ start: number(task.start), duration: number(task.duration) }] : [];
          }),
        }
      : null,
    weight: readWeight(data.weight),
    causes: readCauses(data.causes),
    fixed: readCauses(data.fixed),
    notes: list(data.notes).flatMap((one) => (typeof one === 'string' ? [one.slice(0, 600)] : [])),
    base: {
      state: states.find((state) => state === base.state) ?? 'none',
      address: text(base.address, 300),
      note: textOrNull(base.note),
      from: base.from === 'here' || base.from === 'api' ? base.from : null,
      weight: readWeight(base.weight),
      largest: readLargest(base.largest),
    },
  };
}

/** Reads what a measurement says it is doing. `null` when it is not that. */
export function readGoing(raw: unknown): Going | null {
  const data = record(raw);
  if (!data || typeof data.of !== 'number') return null;
  return {
    profile: profileId(data.profile),
    done: count(data.done),
    of: Math.max(1, count(data.of)),
    base: data.base === true,
    warming: data.warming === true,
    load: count(data.load),
    loads: count(data.loads),
  };
}

export function readSpeedKnown(raw: unknown): SpeedKnown {
  const data = record(raw) ?? {};
  const loads = record(data.loads) ?? {};
  const last = record(data.last) ?? {};
  return {
    browser: textOrNull(data.browser, 60),
    needs: textOrNull(data.needs, 400),
    base: text(data.base, 300),
    baseFrom: data.baseFrom === 'here' || data.baseFrom === 'api' ? data.baseFrom : null,
    percent: typeof data.percent === 'number' ? data.percent : 10,
    loads: { usual: count(loads.usual) || 5, fewest: count(loads.fewest) || 3, most: count(loads.most) || 9 },
    profiles: list(data.profiles).map(readProfile),
    going: readGoing(data.going),
    problem: textOrNull(data.problem),
    last: { mobile: readSpeed(last.mobile), desktop: readSpeed(last.desktop) },
  };
}

/** Which of an element the frames found, as the page's script answered. `null` when it is not an answer to `id`. */
export type SpeedFound = { selector: string; found: boolean; element: PickedElement | null };

export function readSpeedFound(raw: unknown, id: number): SpeedFound[] | null {
  const data = record(raw);
  if (!data || data.type !== 'speed' || data.id !== id) return null;
  return list(data.found).flatMap((one) => {
    const found = record(one);
    if (!found || !text(found.selector)) return [];
    const element = readElement(found.element);
    return [{ selector: text(found.selector, 600), found: found.found === true && element !== null, element }];
  });
}

// ---------- words ----------

const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** "1.9 s" or "450 ms": a time as a person reads it. */
export function timeWords(ms: number): string {
  return ms >= 999.5 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** A number of a metric as it is shown: a time, or, for what moved, a bare number with two places. */
export function valueWords(id: MetricId, value: number): string {
  if (id !== 'cls') return timeWords(value);
  return value < 0.005 ? '0' : value.toFixed(2);
}

/** "1.7–2.4 s", "0.05–0.09": from the best load to the worst. One word when they are the same. */
export function spanWords(id: MetricId, min: number, max: number): string {
  const [low, high] = [valueWords(id, min), valueWords(id, max)];
  if (low === high) return low;
  const [lowUnit, highUnit] = [low.split(' ')[1], high.split(' ')[1]];
  return lowUnit && lowUnit === highUnit ? `${low.split(' ')[0]}–${high}` : `${low}–${high}`;
}

/** What each number is called for short, and what it means, said with its value. */
export const METRIC_WORDS: Record<MetricId, { short: string; said: (value: string) => string }> = {
  lcp: { short: 'LCP', said: (value) => `The largest thing on the first screen was drawn after ${value}` },
  cls: { short: 'CLS', said: (value) => `What moved by itself while the page loaded comes to ${value}` },
  tbt: { short: 'TBT', said: (value) => `Scripts kept the page from answering for ${value}` },
  fcp: { short: 'FCP', said: (value) => `The first text or picture was drawn after ${value}` },
  ttfb: { short: 'TTFB', said: (value) => `The first byte of the page came after ${value}` },
};

/** Google's thresholds, as the core has them: good up to the first, poor above the second. */
const THRESHOLDS: Record<MetricId, [number, number]> = {
  lcp: [2500, 4000],
  cls: [0.1, 0.25],
  tbt: [200, 600],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
};

/** The rating in a word, for those who do not see its colour. */
export const RATING_WORDS: Record<Rating, string> = { good: 'Good', needs: 'Needs work', poor: 'Poor' };

/** "Google calls up to 2.5 s good and more than 4.0 s poor." */
export function thresholdWords(id: MetricId): string {
  const [good, poor] = THRESHOLDS[id];
  const words = (value: number) => (id === 'cls' ? String(value) : timeWords(value));
  // The pair for the blocking time is the one Lighthouse marks a phone's load by: Google names none for it.
  const who = id === 'tbt' ? 'Lighthouse' : 'Google';
  return `${who} calls up to ${words(good)} good and more than ${words(poor)} poor.`;
}

/** The loads of one number in a line, and whether they agree well enough to trust their middle. */
export function spreadWords(id: MetricId, metric: Spread): { text: string; steady: boolean } {
  const loads = many(metric.values.length, 'load', 'loads');
  const span = spanWords(id, metric.min, metric.max);
  if (metric.steady) return { text: `${span} over ${loads}`, steady: true };
  return {
    text: `The loads disagree, ${span} over ${loads}: too far apart to trust the middle one. Close what else keeps this computer busy, or load more times.`,
    steady: false,
  };
}

/** How a number stands against the base, in words, and how it is coloured. */
export type AgainstWords = {
  /** "the base 1.6 s: slower by 19%, more than the 10% allowed". */
  text: string;
  /** `bad` is worse than allowed, `good` is better; `allowed` and `same` carry no colour. */
  tone: 'bad' | 'allowed' | 'good' | 'same';
  /** Why the word may not hold. */
  doubt: string | null;
};

const DOUBT_WORDS = {
  unsteady: 'the loads disagree among themselves, so this may not hold',
  overlap: 'some loads of the two overlap, so this may not hold',
} as const;

export function againstWords(id: MetricId, metric: Measured, percent: number): AgainstWords | null {
  const { against, base } = metric;
  if (!against || !base) return null;
  const theirs = valueWords(id, base.median);
  const doubt = against.doubt ? DOUBT_WORDS[against.doubt] : null;
  if (against.verdict === 'same') return { text: `about the same as the base (${theirs})`, tone: 'same', doubt: null };
  const worse = against.verdict === 'worse';
  const [more, less] = id === 'cls' ? ['moves more', 'moves less'] : ['slower', 'faster'];
  // Twice the base or more is said in times: "4400%" is a number nobody reads.
  const times = base.median > 0 ? metric.median / base.median : 0;
  if (!worse) {
    const by = against.change === null ? '' : ` by ${Math.round(Math.abs(against.change))}%`;
    return { text: `the base ${theirs}: ${less}${by}`, tone: 'good', doubt };
  }
  // A base that had none of it has no share to be worse by, and no allowance to be within.
  if (against.change === null) {
    return { text: `the base ${theirs}: ${more}, where the base had none`, tone: 'bad', doubt };
  }
  const count = times >= 10 ? String(Math.round(times)) : times.toFixed(1);
  const how =
    times < 2
      ? `${more} by ${Math.round(against.change)}%`
      : id === 'cls'
        ? `moves ${count} times more`
        : `${count} times slower`;
  const allowed = against.over ? `more than the ${percent}% allowed` : `within the ${percent}% allowed`;
  return { text: `the base ${theirs}: ${how}, ${allowed}`, tone: against.over ? 'bad' : 'allowed', doubt };
}

/** "LCP 1.9 s, the base 1.6 s: slower by 19%, more than the 10% allowed": one number in one line. */
export function metricLine(id: MetricId, metric: Measured, percent: number): string {
  const against = againstWords(id, metric, percent);
  const own = `${METRIC_WORDS[id].short} ${valueWords(id, metric.median)}`;
  return against ? `${own}, ${against.text}` : `${own} (${RATING_WORDS[metric.rating].toLowerCase()})`;
}

/** One of the small marks at the head of a frame. */
export type Mark = { id: MetricId; short: string; value: string; rating: Rating; title: string };

/** The marks of a measurement: the three numbers Google ranks by, each with what it means for whoever points at it. */
export function speedMarks(result: SpeedResult | null): Mark[] {
  if (!result) return [];
  return MARKED.flatMap((id) => {
    const metric = result.metrics[id];
    if (!metric) return [];
    const value = valueWords(id, metric.median);
    const title = `${METRIC_WORDS[id].said(value)}. ${RATING_WORDS[metric.rating]}: ${thresholdWords(id)}`;
    return [{ id, short: METRIC_WORDS[id].short, value, rating: metric.rating, title }];
  });
}

/**
 * The number on the Speed button: how many of the three numbers Google ranks by are not good in
 * the last measurement of the page on show, and whether one of them is poor. `null` before one.
 */
export function speedBadge(result: SpeedResult | null): { count: number; of: number; poor: boolean } | null {
  if (!result) return null;
  const marks = speedMarks(result);
  const bad = marks.filter((mark) => mark.rating !== 'good');
  return { count: bad.length, of: marks.length, poor: bad.some((mark) => mark.rating === 'poor') };
}

/** The profile a frame's marks are taken from: a phone's width shows the phone's numbers. */
export const profileForWidth = (width: number): ProfileId => (width < 768 ? 'mobile' : 'desktop');

/** "Measured as Mobile, at 412 pixels wide: not in this frame." */
export function marksNote(result: SpeedResult): string {
  return `Measured as ${result.profile.name} in ${result.browser}, not in this frame. ${result.profile.says}`;
}

/** What a running measurement is doing, in a sentence. */
export function goingWords(going: Going): string {
  const whose = going.base ? "the base's page" : 'the page';
  if (going.warming) {
    return `Loading ${whose} once without counting it: the first load wakes the browser and the service up.`;
  }
  return `Loading ${whose}, load ${going.load} of ${going.loads}.`;
}

/** What Measure does, said before it is pressed: the page is really loaded. */
export function measureLine(known: SpeedKnown | null, loads: number, compares: boolean): string {
  const browser = known?.browser ?? 'a browser';
  const turns = compares ? ', in turns with the same page of the base' : '';
  return `Measure loads this page for real, in ${browser} without a window: ${loads} times and once more that is not counted, each time in a page that has seen nothing before${turns}. Whatever the page asks of other sites is asked too.`;
}

/** Why the blocking time stands where the delay of a tap would. */
export const INP_LINE =
  'How long a real tap waits (INP) cannot be measured without a person who taps. The time scripts kept the page from answering (TBT) stands in for it, as in every measurement made in a laboratory.';

/** "How /pricing loads on a phone". */
export function speedHeadline(result: SpeedResult): string {
  return `How ${result.path} loads on ${result.profile.id === 'mobile' ? 'a phone' : 'a desktop'}`;
}

/** How the measurement went: how many loads, in what, and where a load ends. */
export function measuredLine(result: SpeedResult): string {
  const parts = [
    result.stopped || result.broke
      ? `${many(result.loads, 'load', 'loads')} of the ${result.asked} asked for, in ${result.browser}.`
      : `${many(result.loads, 'load', 'loads')} in ${result.browser}.`,
    'The middle load is told for each number, with the best and the worst.',
    `A load ends ${Math.round(result.quiet / 1000)} s after the page has loaded and nothing it asked for is on its way, or after ${Math.round(result.limit / 1000)} s.`,
  ];
  if (result.stopped) parts.push('The measurement was stopped.');
  if (result.broke) parts.push(result.broke);
  return parts.join(' ');
}

/** The comparison with the base in one line: how it was made, or why there is none. */
export function speedBaseLine(result: SpeedResult): string {
  const { base } = result;
  switch (base.state) {
    case 'none':
      return 'No base is known to compare with, so the numbers stand against the thresholds Google publishes. Start the base of the service in Run, or give its address under SEO.';
    case 'compared':
      return `Loaded in turns with the same page of the base at ${base.address}: each number is compared with the base's and with nothing else. The task may be worse by ${result.percent}%.`;
    default:
      return base.note ?? `The base at ${base.address} could not be compared with.`;
  }
}

/** `<img#hero>`, `<p.lead>`, `<h1>`: an element by what it is. */
export function speedElementName(element: SpeedElement): string {
  const mark = element.id ? `#${element.id}` : element.classes[0] ? `.${element.classes[0]}` : '';
  return `<${element.tag}${mark}>`;
}

/** An address as it is shown: one of the page's own service without the service. */
function shortAddress(url: string): string {
  const own = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)$/.exec(url);
  return own ? own[3] : url;
}

/** The largest thing in words: what it is, what it reads or which picture it is, and how large. */
export function largestWords(largest: Largest): string {
  const element = largest.element;
  if (!element) return 'An element that has left the page since';
  const what = largest.url
    ? `the picture ${shortAddress(largest.url)}`
    : element.text
      ? `“${element.text}”`
      : 'no text of its own';
  const others =
    largest.of > 1 && largest.same < largest.of
      ? ` In ${largest.of - largest.same} of ${largest.of} loads another element was the largest.`
      : '';
  return `${speedElementName(element)}, ${what}, ${element.width} by ${element.height} pixels.${others}`;
}

/** "moved 110 pixels down, in 2 moves": how far an element went. */
export function movedWords(one: Shifted): string {
  const [right, down] = one.moved;
  const ways = [
    down !== 0 ? `${Math.abs(down)} pixels ${down > 0 ? 'down' : 'up'}` : '',
    right !== 0 ? `${Math.abs(right)} pixels to the ${right > 0 ? 'right' : 'left'}` : '',
  ].filter(Boolean);
  const moved = ways.length > 0 ? `moved ${ways.join(' and ')}` : 'changed its size';
  return one.times > 1 ? `${moved}, in ${one.times} moves` : moved;
}

/** "812 KB", "1.4 MB" or "640 bytes", as the core says them. */
export function weightWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1_048_576) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

const KIND_WORDS: Record<string, string> = {
  document: 'The page itself',
  script: 'Scripts',
  style: 'Style sheets',
  picture: 'Pictures',
  font: 'Fonts',
  other: 'Everything else',
};
export const kindWords = (kind: string) => KIND_WORDS[kind] ?? kind;

/** "812 KB in 6 requests; the base's page 790 KB in 6". */
export function weightLine(weight: Weight, base: Weight | null): string {
  const own = `${weightWords(weight.bytes)} in ${many(weight.requests, 'request', 'requests')}`;
  return base ? `${own}; the base's page ${weightWords(base.bytes)} in ${base.requests}` : own;
}

/** Where the elements a measurement named are in the frames, and where they were written. */
export type SpeedPlace = {
  /** The file and line, when a frame's page says them. */
  file: string | null;
  line: number | null;
  column: number | null;
  nearby: boolean;
  /** The widths on show whose page does not have the element. */
  missing: number[];
  /** Whether any frame has it. */
  found: boolean;
};

/**
 * Puts together what the frames answered, by selector. The place in the code is the one the
 * narrowest frame that knows it gives: every width shows the same page, written in the same files.
 */
export function speedPlaces(answers: { width: number; found: SpeedFound[] }[]): Record<string, SpeedPlace> {
  const places: Record<string, SpeedPlace> = {};
  for (const answer of [...answers].sort((a, b) => a.width - b.width)) {
    for (const one of answer.found) {
      const place = (places[one.selector] ??= {
        file: null,
        line: null,
        column: null,
        nearby: false,
        missing: [],
        found: false,
      });
      if (!one.found || !one.element) {
        place.missing.push(answer.width);
        continue;
      }
      place.found = true;
      if (place.file === null && one.element.file) {
        place.file = one.element.file;
        place.line = one.element.line;
        place.column = one.element.column;
        place.nearby = one.element.nearby;
      }
    }
  }
  return places;
}

/** A place as it is shown and opened: the path from the task's folder, and whether the editor can open it. */
export function speedPlaceLabel(
  place: SpeedPlace,
  cwd: string,
): { path: string; label: string; opens: boolean } | null {
  if (!place.file) return null;
  const path = sourcePath(place.file, cwd);
  return { path, label: place.line ? `${path}, line ${place.line}` : path, opens: canOpen(path) };
}

/** What is outlined in a frame when the user asks to see what was measured. */
export type PageMark = { selector: string; kind: 'largest' | 'moved'; label: string };

/** The largest thing and what moved, as marks for the page: each says what it is in words. */
export function pageMarks(result: SpeedResult | null): PageMark[] {
  if (!result) return [];
  const marks: PageMark[] = [];
  const largest = result.largest?.element?.selector;
  const time = result.metrics.lcp ? `, drawn after ${valueWords('lcp', result.metrics.lcp.median)}` : '';
  if (largest) marks.push({ selector: largest, kind: 'largest', label: `LCP: the largest thing${time}` });
  for (const one of result.shifted) {
    const selector = one.element?.selector;
    // One outline for one element: the largest thing that also moved keeps the outline of the largest.
    if (!selector || marks.some((mark) => mark.selector === selector)) continue;
    marks.push({ selector, kind: 'moved', label: `CLS: ${movedWords(one)}` });
  }
  return marks;
}

function whereWords(selector: string | null, places: Record<string, SpeedPlace>, cwd: string): string {
  const place = selector ? places[selector] : undefined;
  const label = place ? speedPlaceLabel(place, cwd) : null;
  const where = label ? `${place!.nearby ? 'near ' : ''}${label.label}` : 'no file is known';
  return selector ? `Selector: ${selector}. Where: ${where}.` : `Where: ${where}.`;
}

/** The lines every telling of a measurement is made of: the numbers, the elements, the causes. */
function speedLines(result: SpeedResult, cwd: string, places: Record<string, SpeedPlace>): string[] {
  const lines = [
    `${speedHeadline(result)}, measured in ${result.browser}: ${many(result.loads, 'load', 'loads')}, the middle one told. ${result.profile.says}`,
    speedBaseLine(result),
    '',
  ];
  for (const id of METRICS) {
    const metric = result.metrics[id];
    if (!metric) continue;
    const value = valueWords(id, metric.median);
    const spread = spreadWords(id, metric);
    const against = againstWords(id, metric, result.percent);
    const judged = against
      ? `Against ${against.text}${against.doubt ? ` (${against.doubt})` : ''}.`
      : `${RATING_WORDS[metric.rating]}: ${thresholdWords(id)}`;
    lines.push(
      `- ${METRIC_WORDS[id].short}: ${METRIC_WORDS[id].said(value)} (${spread.steady ? spread.text : `${spanWords(id, metric.min, metric.max)}, the loads disagree`}). ${judged}`,
    );
  }
  if (result.largest) {
    lines.push('', `The largest thing on the first screen: ${largestWords(result.largest)}`);
    lines.push(whereWords(result.largest.element?.selector ?? null, places, cwd));
  }
  if (result.shifted.length > 0) {
    lines.push('', 'What moved by itself:');
    for (const one of result.shifted) {
      const name = one.element
        ? `${speedElementName(one.element)}${one.element.text ? ` “${one.element.text}”` : ''}`
        : 'An element that has left the page since';
      lines.push(`- ${name} ${movedWords(one)}. ${whereWords(one.element?.selector ?? null, places, cwd)}`);
    }
  }
  if (result.tasks && result.tasks.longest.length > 0) {
    const longest = result.tasks.longest.map((task) => `${timeWords(task.duration)} at ${timeWords(task.start)}`);
    lines.push('', `The longest stretches a script held the page for: ${longest.join(', ')}.`);
  }
  if (result.weight) {
    const kinds = result.weight.kinds
      .filter((kind) => kind.requests > 0)
      .map((kind) => `${kindWords(kind.kind).toLowerCase()} ${weightWords(kind.bytes)} in ${kind.requests}`);
    lines.push('', `The page weighed ${weightLine(result.weight, result.base.weight)}: ${kinds.join(', ')}.`);
  }
  const tell = (cause: Cause) => {
    lines.push(`- ${cause.text.replace(/`/g, '')}`);
    for (const item of cause.items) {
      const weight = item.bytes === null ? '' : `, ${weightWords(item.bytes)}`;
      const against = item.against === 'new' ? ', new with this task' : item.against === 'before' ? ', as before' : '';
      lines.push(`  - ${item.name}${weight}${against}`);
    }
    if (cause.more > 0) lines.push(`  - and ${cause.more} more`);
  };
  if (result.causes.length > 0) {
    lines.push('', 'The usual causes it shows:');
    result.causes.forEach(tell);
  }
  if (result.fixed.length > 0) {
    lines.push('', 'Mended by this task (the base does these, the task does not):');
    result.fixed.forEach(tell);
  }
  for (const note of result.notes) lines.push('', note.replace(/`/g, ''));
  return lines;
}

/** The three marked numbers in a row: "LCP 1.9 s, CLS 0.07, TBT 450 ms". */
function marksRow(result: SpeedResult): string {
  return speedMarks(result)
    .map((mark) => `${mark.short} ${mark.value}`)
    .join(', ');
}

/** A measurement, for the agent: what goes along with the next message. */
export function speedForAgent(
  result: SpeedResult,
  cwd: string,
  places: Record<string, SpeedPlace>,
): { title: string; text: string } {
  return {
    title: `Speed of ${result.path}, ${result.profile.name}: ${marksRow(result) || 'no number could be measured'}`,
    text: speedLines(result, cwd, places).join('\n'),
  };
}

/** The numbers a task made of a measurement is about: those worse than the base allows, else those that are not good. */
function toMend(result: SpeedResult): { id: MetricId; over: boolean }[] {
  const over = METRICS.filter((id) => result.metrics[id]?.against?.over).map((id) => ({ id, over: true }));
  if (over.length > 0) return over;
  return MARKED.filter((id) => result.metrics[id] && result.metrics[id].rating !== 'good').map((id) => ({
    id,
    over: false,
  }));
}

/** A task for an agent, made of a measurement: what is slow, what was seen, and when it is done. */
export function taskFromSpeed(
  result: SpeedResult,
  cwd: string,
  places: Record<string, SpeedPlace>,
): { title: string; text: string } {
  const mend = toMend(result);
  const named = mend.map(({ id }) => `${METRIC_WORDS[id].short} ${valueWords(id, result.metrics[id]!.median)}`);
  const title =
    mend.length === 0
      ? `Make ${result.path} load faster`
      : mend[0].over
        ? `Make ${result.path} load as it did on the base: ${named.join(', ')}`
        : `Make ${result.path} load faster: ${named.join(', ')}`;
  const done = mend.map(({ id, over }) => {
    const metric = result.metrics[id]!;
    const now = valueWords(id, metric.median);
    if (over && metric.base) {
      return `- ${METRIC_WORDS[id].short} of ${result.path} is not worse than the base's by more than ${result.percent}%, measured the same way (now ${now}, the base ${valueWords(id, metric.base.median)})`;
    }
    const good = id === 'cls' ? String(THRESHOLDS[id][0]) : timeWords(THRESHOLDS[id][0]);
    return `- ${METRIC_WORDS[id].short} of ${result.path} is ${good} or less, measured the same way (now ${now})`;
  });
  // The line the editor checks itself: against the base where the task made a number worse, against
  // what Google calls good where a number is not good.
  const asked: VitalsAsk = {
    kind: 'vitals',
    path: result.path,
    profile: result.profile.id,
    against: mend.filter((one) => one.over).map(({ id }) => ({ metric: id, percent: result.percent })),
    atMost: mend.filter((one) => !one.over).map(({ id }) => ({ metric: id, value: THRESHOLDS[id][0] })),
  };
  const lines = [
    ...speedLines(result, cwd, places),
    '',
    'Everything above was measured, not guessed.',
    '',
    'Done when:',
    ...(mend.length > 0 ? [`- ${lineOf(asked)}`] : []),
    ...(done.length > 0 ? done : ['- the numbers above are better, measured the same way']),
    '- the page looks and works as it did',
    ...(mend.length > 0 ? ['', CHECKED_BY_EDITOR] : []),
  ];
  return { title, text: lines.join('\n') };
}
