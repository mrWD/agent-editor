import { describe, expect, it } from 'vitest';
import {
  againstWords,
  goingWords,
  largestWords,
  marksNote,
  measuredLine,
  measureLine,
  metricLine,
  movedWords,
  pageMarks,
  profileForWidth,
  readGoing,
  readSpeed,
  readSpeedFound,
  readSpeedKnown,
  spanWords,
  speedBadge,
  speedBaseLine,
  speedForAgent,
  speedHeadline,
  speedMarks,
  speedPlaceLabel,
  speedPlaces,
  spreadWords,
  taskFromSpeed,
  thresholdWords,
  timeWords,
  valueWords,
  weightLine,
  weightWords,
  briefLine,
  lineAt,
  lineMarks,
  lineRows,
  lineScale,
  shiftMoment,
  speedFinding,
  speedFixPrompt,
  speedToMend,
  tickWords,
  METRIC_WORDS,
  type LineRequest,
  type Measured,
  type SpeedResult,
  type Timeline,
} from './vitals';

const spread = (values: number[], steady = true) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { values, median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted.at(-1)!, steady };
};

/** What the core answers for a page that got slower with the task, measured as a phone. */
const answer = () => ({
  path: '/tea',
  profile: {
    id: 'mobile',
    name: 'Mobile',
    says: 'A phone: a screen 412 by 823 pixels, a slow 4G network (every answer waits 563 ms and then comes at 1.5 Mbit/s) and a processor slowed 4 times.',
  },
  browser: 'Chrome',
  address: 'localhost:5173',
  at: 1_800_000_000_000,
  took: 61_000,
  asked: 5,
  loads: 5,
  stopped: false,
  broke: null,
  percent: 10,
  quiet: 2000,
  limit: 45_000,
  status: 200,
  metrics: {
    lcp: {
      ...spread([1900, 1880, 1930, 1700, 2400]),
      rating: 'good',
      base: spread([1600, 1580, 1640, 1590, 1610]),
      against: { change: 18.8, verdict: 'worse', over: true, doubt: null },
    },
    cls: {
      ...spread([0.07, 0.07, 0.07, 0.07, 0.07]),
      rating: 'good',
      base: spread([0, 0, 0, 0, 0]),
      against: { change: null, verdict: 'worse', over: true, doubt: null },
    },
    tbt: {
      ...spread([450, 430, 470, 450, 440]),
      rating: 'needs',
      base: spread([10, 10, 12, 10, 10]),
      against: { change: 4400, verdict: 'worse', over: true, doubt: null },
    },
    fcp: {
      ...spread([1500, 1480, 1520, 1500, 1490]),
      rating: 'good',
      base: spread([1600, 1610, 1590, 1600, 1620]),
      against: { change: -6.3, verdict: 'better', over: false, doubt: 'overlap' },
    },
    ttfb: {
      ...spread([564, 565, 564, 563, 564]),
      rating: 'good',
      base: spread([564, 564, 563, 564, 565]),
      against: { change: 0, verdict: 'same', over: false, doubt: null },
    },
  },
  largest: {
    time: 1900,
    size: 144_000,
    url: 'http://localhost:5173/hero.png',
    element: {
      tag: 'IMG',
      id: 'hero',
      classes: [],
      text: 'A field of tea',
      width: 480,
      height: 300,
      selector: '#hero',
    },
    same: 4,
    of: 5,
  },
  shifted: [
    {
      element: { tag: 'p', id: null, classes: ['lead', 'wide'], text: 'Picked in May', selector: 'body > p' },
      sum: 0.07,
      times: 2,
      moved: [0, 110],
      at: 2300,
    },
    { element: { tag: 'img', id: 'hero', selector: '#hero' }, sum: 0.05, times: 1, moved: [0, 110], at: 2300 },
    { element: null, sum: 0.002, times: 1, moved: [0, 0], at: 900 },
  ],
  tasks: {
    count: 3,
    longest: [
      { start: 2000, duration: 500 },
      { start: 900, duration: 80 },
    ],
  },
  weight: {
    requests: 6,
    bytes: 1_266_821,
    kinds: [
      { kind: 'document', requests: 1, bytes: 1244 },
      { kind: 'script', requests: 1, bytes: 30_174 },
      { kind: 'style', requests: 0, bytes: 0 },
      { kind: 'picture', requests: 2, bytes: 461_754 },
      { kind: 'font', requests: 1, bytes: 773_387 },
      { kind: 'other', requests: 1, bytes: 262 },
    ],
  },
  causes: [
    {
      kind: 'picture.unsized',
      text: 'A picture has no `width` and `height`, so the page keeps no room for it and what stands below moves when it comes.',
      items: [{ name: '/hero.png', selector: '#hero', bytes: 432_650, against: 'new' }],
      more: 0,
    },
    {
      kind: 'picture.format',
      text: '2 pictures of 20 KB or more are a JPEG, a PNG or a GIF (451 KB together). The same picture as WebP or AVIF weighs less.',
      items: [
        { name: '/hero.png', selector: '#hero', bytes: 432_650, against: 'before' },
        { name: '/far.png', selector: null, bytes: null, against: 'odd' },
      ],
      more: 3,
    },
  ],
  fixed: [
    {
      kind: 'blocking.script',
      text: 'Nothing is drawn until 1 script (9 KB) has come and run. With `defer` or `async` the page is drawn first.',
      items: [{ name: '/old.js', selector: null, bytes: 9000, against: null }],
      more: 0,
    },
  ],
  notes: ['The server answered 404 for this page: what was measured is the page of that answer.'],
  base: {
    state: 'compared',
    address: 'localhost:4000',
    note: null,
    from: 'api',
    weight: { requests: 5, bytes: 493_000, kinds: [{ kind: 'picture', requests: 2, bytes: 461_754 }] },
    largest: { time: 1600, url: '', element: { tag: 'h1', text: 'Green tea', selector: 'body > h1' }, same: 5, of: 5 },
    timeline: {
      firstPaint: 1400,
      largest: 1600,
      end: 1760,
      requests: [],
      untimed: 0,
      more: 0,
      shifts: [{ time: 1760, value: 0.02 }],
      tasks: [],
      blocking: 0,
      shift: 0.02,
    },
  },
  timeline: {
    firstPaint: 1500,
    largest: 1900,
    end: 2500,
    requests: [
      {
        name: '/tea',
        kind: 'document',
        start: 0,
        end: 600,
        bytes: 1244,
        status: 200,
        failed: false,
        against: 'before',
      },
      {
        name: '/hero.png',
        kind: 'picture',
        start: 700,
        end: 1850,
        bytes: 812_000,
        status: 200,
        failed: false,
        against: 'before',
      },
      {
        name: '/policy.json',
        kind: 'other',
        start: 1650,
        end: 2170,
        bytes: 300,
        status: 200,
        failed: false,
        against: 'new',
      },
      { name: '/gone.css', kind: 'style', start: 620, end: 610, bytes: 0, status: 0, failed: true, against: 'odd' },
    ],
    untimed: 1,
    more: 0,
    shifts: [{ time: 2300, value: 0.07 }],
    tasks: [{ start: 2000, duration: 500 }],
    blocking: 450,
    shift: 0.07,
  },
});

const read = (change: (raw: ReturnType<typeof answer>) => void = () => {}): SpeedResult => {
  const raw = answer();
  change(raw);
  return readSpeed(raw)!;
};

describe('the speed of a page', () => {
  it('reads what the core measured, and nothing it did not say', () => {
    const result = read();
    expect(result.path).toBe('/tea');
    expect(result.profile.id).toBe('mobile');
    expect(result.metrics.lcp).toMatchObject({ median: 1900, min: 1700, max: 2400, steady: true, rating: 'good' });
    expect(result.metrics.lcp!.against).toEqual({ change: 18.8, verdict: 'worse', over: true, doubt: null });
    expect(result.metrics.fcp!.against!.doubt).toBe('overlap');
    expect(result.largest!.element).toMatchObject({ tag: 'img', id: 'hero', selector: '#hero', width: 480 });
    expect(result.shifted.map((one) => one.element?.selector ?? null)).toEqual(['body > p', '#hero', null]);
    expect(result.shifted[0].element!.classes).toEqual(['lead', 'wide']);
    expect(result.causes[1].items.map((item) => [item.bytes, item.against])).toEqual([
      [432_650, 'before'],
      [null, null],
    ]);
    expect(result.base).toMatchObject({ state: 'compared', address: 'localhost:4000', from: 'api' });
    expect(result.base.weight!.bytes).toBe(493_000);

    // A number the browser named none of is none here, and a comparison needs a base to be one.
    const blank = read((raw) => {
      (raw.metrics as Record<string, unknown>).lcp = null;
      (raw.metrics.tbt as Record<string, unknown>).base = null;
    });
    expect(blank.metrics.lcp).toBeNull();
    expect(blank.metrics.tbt!.against).toBeNull();

    expect(readSpeed(null)).toBeNull();
    expect(readSpeed({ path: 'tea' })).toBeNull();
    // What is not said is taken as nothing, never as something.
    const bare = readSpeed({ path: '/' })!;
    expect(bare.metrics).toEqual({ lcp: null, cls: null, tbt: null, fcp: null, ttfb: null });
    expect([bare.largest, bare.weight, bare.tasks, bare.base.state]).toEqual([null, null, null, 'none']);
    expect(bare.profile).toEqual({ id: 'mobile', name: 'Mobile', says: '' });
  });

  it('reads what is known before anything is measured', () => {
    const known = readSpeedKnown({
      browser: 'Chrome',
      needs: null,
      base: 'localhost:4000',
      baseFrom: 'api',
      percent: 25,
      loads: { usual: 5, fewest: 3, most: 9 },
      profiles: [answer().profile, { id: 'desktop', name: 'Desktop', says: 'A desktop.' }],
      going: { profile: 'desktop', done: 3, of: 12, base: true, warming: false, load: 2, loads: 5 },
      problem: null,
      last: { mobile: answer(), desktop: null },
    });
    expect(known.percent).toBe(25);
    expect(known.profiles.map((one) => one.id)).toEqual(['mobile', 'desktop']);
    expect(known.going).toEqual({ profile: 'desktop', done: 3, of: 12, base: true, warming: false, load: 2, loads: 5 });
    expect(known.last.mobile?.path).toBe('/tea');
    expect(known.last.desktop).toBeNull();

    // An older core, or none: nothing is known, and nothing breaks.
    const none = readSpeedKnown(undefined);
    expect(none).toMatchObject({ browser: null, needs: null, base: '', percent: 10, going: null, profiles: [] });
    expect(none.loads).toEqual({ usual: 5, fewest: 3, most: 9 });
    expect(readGoing({ taskId: 'x' })).toBeNull();
  });

  it('says a number as a person reads it', () => {
    expect(timeWords(450)).toBe('450 ms');
    expect(timeWords(999.4)).toBe('999 ms');
    expect(timeWords(999.6)).toBe('1.0 s');
    expect(timeWords(1900)).toBe('1.9 s');
    expect(valueWords('lcp', 5464)).toBe('5.5 s');
    expect(valueWords('cls', 0.0704)).toBe('0.07');
    expect(valueWords('cls', 0.004)).toBe('0');
    expect(valueWords('cls', 0)).toBe('0');
    expect(spanWords('lcp', 1700, 2400)).toBe('1.7–2.4 s');
    expect(spanWords('tbt', 430, 1200)).toBe('430 ms–1.2 s');
    expect(spanWords('ttfb', 564, 564.4)).toBe('564 ms');
    expect(spanWords('cls', 0.05, 0.09)).toBe('0.05–0.09');
    expect(weightWords(640)).toBe('640 bytes');
    expect(weightWords(831_488)).toBe('812 KB');
    expect(weightWords(1_468_006)).toBe('1.4 MB');
  });

  it('says whose thresholds a number stands against', () => {
    expect(thresholdWords('lcp')).toBe('Google calls up to 2.5 s good and more than 4.0 s poor.');
    expect(thresholdWords('cls')).toBe('Google calls up to 0.1 good and more than 0.25 poor.');
    // Google names no pair for the blocking time: the one used is Lighthouse's.
    expect(thresholdWords('tbt')).toBe('Lighthouse calls up to 200 ms good and more than 600 ms poor.');
  });

  it('says the spread of the loads, and when they are too far apart to trust', () => {
    const result = read();
    expect(spreadWords('lcp', result.metrics.lcp!)).toEqual({ text: '1.7–2.4 s over 5 loads', steady: true });
    const wild = { ...result.metrics.lcp!, steady: false, min: 1200, max: 2900 };
    expect(spreadWords('lcp', wild)).toEqual({
      text: 'The loads disagree, 1.2–2.9 s over 5 loads: too far apart to trust the middle one. Close what else keeps this computer busy, or load more times.',
      steady: false,
    });
  });

  it('sets a number against the base in words, coloured by the allowance', () => {
    const { metrics, percent } = read();
    expect(againstWords('lcp', metrics.lcp!, percent)).toEqual({
      text: 'the base 1.6 s: slower by 19%, more than the 10% allowed',
      tone: 'bad',
      doubt: null,
    });
    // The same difference under a wider allowance is said, and not marked.
    const allowed: Measured = { ...metrics.lcp!, against: { ...metrics.lcp!.against!, over: false } };
    expect(againstWords('lcp', allowed, 25)).toMatchObject({
      text: 'the base 1.6 s: slower by 19%, within the 25% allowed',
      tone: 'allowed',
    });
    // A base that had none of it has no share to be worse by.
    expect(againstWords('cls', metrics.cls!, percent)).toMatchObject({
      text: 'the base 0: moves more, where the base had none',
      tone: 'bad',
    });
    // Many times the base is said in times.
    expect(againstWords('tbt', metrics.tbt!, percent)!.text).toBe(
      'the base 10 ms: 45 times slower, more than the 10% allowed',
    );
    const double: Measured = { ...metrics.cls!, median: 0.23, base: { ...metrics.cls!.base!, median: 0.1 } };
    double.against = { change: 130, verdict: 'worse', over: true, doubt: null };
    expect(againstWords('cls', double, percent)!.text).toBe(
      'the base 0.10: moves 2.3 times more, more than the 10% allowed',
    );
    expect(againstWords('fcp', metrics.fcp!, percent)).toEqual({
      text: 'the base 1.6 s: faster by 6%',
      tone: 'good',
      doubt: 'some loads of the two overlap, so this may not hold',
    });
    expect(againstWords('ttfb', metrics.ttfb!, percent)).toEqual({
      text: 'about the same as the base (564 ms)',
      tone: 'same',
      doubt: null,
    });
    const unsteady: Measured = { ...metrics.lcp!, against: { ...metrics.lcp!.against!, doubt: 'unsteady' } };
    expect(againstWords('lcp', unsteady, percent)!.doubt).toBe(
      'the loads disagree among themselves, so this may not hold',
    );
    expect(againstWords('lcp', { ...metrics.lcp!, base: null, against: null }, percent)).toBeNull();

    expect(metricLine('lcp', metrics.lcp!, percent)).toBe(
      'LCP 1.9 s, the base 1.6 s: slower by 19%, more than the 10% allowed',
    );
    expect(metricLine('tbt', { ...metrics.tbt!, base: null, against: null }, percent)).toBe('TBT 450 ms (needs work)');
  });

  it('marks the three numbers Google ranks by at the head of a frame, each said in words', () => {
    const marks = speedMarks(read());
    expect(marks.map((mark) => `${mark.short} ${mark.value} ${mark.rating}`)).toEqual([
      'LCP 1.9 s good',
      'CLS 0.07 good',
      'TBT 450 ms needs',
    ]);
    expect(marks[0].title).toBe(
      'The largest thing on the first screen was drawn after 1.9 s. Good: Google calls up to 2.5 s good and more than 4.0 s poor.',
    );
    expect(marks[2].title).toBe(
      'Scripts kept the page from answering for 450 ms. Needs work: Lighthouse calls up to 200 ms good and more than 600 ms poor.',
    );
    // A number the browser named none of has no mark, and no measurement has none at all.
    expect(speedMarks(read((raw) => ((raw.metrics as Record<string, unknown>).cls = null))).map((m) => m.id)).toEqual([
      'lcp',
      'tbt',
    ]);
    expect(speedMarks(null)).toEqual([]);
    // The button counts those that are not good, and says when one is poor.
    expect(speedBadge(read())).toEqual({ count: 1, of: 3, poor: false });
    expect(
      speedBadge(read((raw) => ((raw.metrics as Record<string, { rating: string }>).lcp.rating = 'poor'))),
    ).toEqual({ count: 2, of: 3, poor: true });
    expect(speedBadge(null)).toBeNull();
    // A phone's width shows what was measured as a phone, anything wider as a desktop.
    expect([320, 767, 768, 1600].map(profileForWidth)).toEqual(['mobile', 'mobile', 'desktop', 'desktop']);
    expect(marksNote(read())).toMatch(
      /^Measured as Mobile in Chrome, not in this frame\. A phone: a screen 412 by 823/,
    );
  });

  it('says what a running measurement is doing, and what Measure will do', () => {
    const going = readGoing({ profile: 'mobile', done: 0, of: 12, base: false, warming: true })!;
    expect(goingWords(going)).toBe(
      'Loading the page once without counting it: the first load wakes the browser and the service up.',
    );
    expect(goingWords({ ...going, base: true })).toMatch(/^Loading the base's page once without counting it/);
    expect(goingWords({ ...going, warming: false, base: true, load: 2, loads: 5 })).toBe(
      "Loading the base's page, load 2 of 5.",
    );
    const known = readSpeedKnown({ browser: 'Edge' });
    expect(measureLine(known, 5, true)).toBe(
      'Measure loads this page for real, in Edge without a window: 5 times and once more that is not counted, each time in a page that has seen nothing before, in turns with the same page of the base. Whatever the page asks of other sites is asked too.',
    );
    expect(measureLine(null, 3, false)).toMatch(
      /^Measure loads this page for real, in a browser without a window: 3 times/,
    );
    expect(measureLine(null, 3, false)).not.toContain('the base');
  });

  it('says in lines how the measurement went and what it was compared with', () => {
    const result = read();
    expect(speedHeadline(result)).toBe('How /tea loads on a phone');
    expect(speedHeadline(read((raw) => (raw.profile.id = 'desktop')))).toBe('How /tea loads on a desktop');
    expect(measuredLine(result)).toBe(
      '5 loads in Chrome. The middle load is told for each number, with the best and the worst. A load ends 2 s after the page has loaded and nothing it asked for is on its way, or after 45 s.',
    );
    const stopped = read((raw) => Object.assign(raw, { stopped: true, loads: 2 }));
    expect(measuredLine(stopped)).toMatch(/^2 loads of the 5 asked for, in Chrome\..* The measurement was stopped\.$/);
    const broke = read((raw) => Object.assign(raw, { broke: 'Nothing answers at localhost:5173 any more.', loads: 1 }));
    expect(measuredLine(broke)).toMatch(/^1 load of the 5 asked for.* Nothing answers at localhost:5173 any more\.$/);

    expect(speedBaseLine(result)).toBe(
      "Loaded in turns with the same page of the base at localhost:4000: each number is compared with the base's and with nothing else. The task may be worse by 10%.",
    );
    expect(speedBaseLine(read((raw) => (raw.base.state = 'none')))).toMatch(
      /^No base is known to compare with, so the numbers stand against the thresholds Google publishes\./,
    );
    const silent = read((raw) =>
      Object.assign(raw.base, { state: 'silent', note: 'Nothing answers at localhost:4000.' }),
    );
    expect(speedBaseLine(silent)).toBe('Nothing answers at localhost:4000.');
  });

  it('names the largest thing, what moved and what the page weighed', () => {
    const result = read();
    expect(largestWords(result.largest!)).toBe(
      '<img#hero>, the picture /hero.png, 480 by 300 pixels. In 1 of 5 loads another element was the largest.',
    );
    expect(largestWords(result.base.largest!)).toBe('<h1>, “Green tea”, 0 by 0 pixels.');
    expect(largestWords({ ...result.largest!, element: null })).toBe('An element that has left the page since');
    // A picture of another site keeps its whole address.
    expect(largestWords({ ...result.largest!, url: 'https://cdn.example.com/hero.png', same: 5 })).toBe(
      '<img#hero>, the picture https://cdn.example.com/hero.png, 480 by 300 pixels.',
    );
    expect(movedWords(result.shifted[0])).toBe('moved 110 pixels down, in 2 moves');
    expect(movedWords({ ...result.shifted[1], moved: [-12, -40] })).toBe(
      'moved 40 pixels up and 12 pixels to the left',
    );
    expect(movedWords(result.shifted[2])).toBe('changed its size');
    expect(weightLine(result.weight!, result.base.weight)).toBe("1.2 MB in 6 requests; the base's page 481 KB in 5");
    expect(weightLine({ requests: 1, bytes: 900, kinds: [] }, null)).toBe('900 bytes in 1 request');
  });

  it('outlines the largest thing and what moved, one outline to an element', () => {
    expect(pageMarks(read())).toEqual([
      { selector: '#hero', kind: 'largest', label: 'LCP: the largest thing, drawn after 1.9 s' },
      { selector: 'body > p', kind: 'moved', label: 'CLS: moved 110 pixels down, in 2 moves' },
    ]);
    expect(pageMarks(null)).toEqual([]);
  });

  it('reads which elements a frame has only from the answer to its own question', () => {
    const element = { tag: 'img', selector: '#hero', file: '/work/shop/src/Hero.tsx', line: 12, column: 5 };
    const said = {
      source: 'ae-preview-page',
      type: 'speed',
      id: 7,
      found: [
        { selector: '#hero', found: true, element },
        { selector: 'body > p', found: false, element: null },
        { selector: '', found: true, element },
      ],
    };
    const found = readSpeedFound(said, 7)!;
    expect(found.map((one) => [one.selector, one.found])).toEqual([
      ['#hero', true],
      ['body > p', false],
    ]);
    expect(found[0].element).toMatchObject({ file: '/work/shop/src/Hero.tsx', line: 12 });
    expect(readSpeedFound(said, 8)).toBeNull();
    expect(readSpeedFound({ ...said, type: 'standing' }, 7)).toBeNull();
  });

  it('finds the place of an element from the frames that have it, and names those that do not', () => {
    const element = (file: string | null, nearby = false) =>
      readSpeedFound(
        {
          type: 'speed',
          id: 1,
          found: [
            {
              selector: '#hero',
              found: true,
              element: { tag: 'img', selector: '#hero', file, line: 12, column: 5, nearby },
            },
          ],
        },
        1,
      )![0];
    const missing = { selector: '#hero', found: false, element: null };
    const places = speedPlaces([
      { width: 1024, found: [element('/work/shop/src/Wide.tsx')] },
      { width: 320, found: [missing, { selector: 'body > p', found: false, element: null }] },
      { width: 768, found: [element('/work/shop/src/Hero.tsx', true)] },
    ]);
    // The narrowest frame that has it says where it was written; the one that has not is named.
    expect(places['#hero']).toEqual({
      file: '/work/shop/src/Hero.tsx',
      line: 12,
      column: 5,
      nearby: true,
      missing: [320],
      found: true,
    });
    expect(places['body > p']).toMatchObject({ found: false, missing: [320], file: null });
    expect(speedPlaceLabel(places['#hero'], '/work/shop')).toEqual({
      path: 'src/Hero.tsx',
      label: 'src/Hero.tsx, line 12',
      opens: true,
    });
    expect(speedPlaceLabel(places['body > p'], '/work/shop')).toBeNull();
    // A file outside the task's folder is named, and not opened.
    const outside = speedPlaces([{ width: 320, found: [element('/elsewhere/Hero.tsx')] }]);
    expect(speedPlaceLabel(outside['#hero'], '/work/shop')).toMatchObject({ opens: false });
    // A page that leaves no trace of its files is found, without a file.
    expect(speedPlaces([{ width: 320, found: [element(null)] }])['#hero']).toMatchObject({ found: true, file: null });
  });

  it('puts a measurement into words for the agent, with the elements and their files', () => {
    const result = read();
    const places = speedPlaces([
      {
        width: 320,
        found: readSpeedFound(
          {
            type: 'speed',
            id: 1,
            found: [
              {
                selector: '#hero',
                found: true,
                element: { tag: 'img', selector: '#hero', file: '/work/shop/src/Hero.tsx', line: 12 },
              },
            ],
          },
          1,
        )!,
      },
    ]);
    const made = speedForAgent(result, '/work/shop', places);
    expect(made.title).toBe('Speed of /tea, Mobile: LCP 1.9 s, CLS 0.07, TBT 450 ms');
    const lines = made.text.split('\n');
    expect(lines[0]).toBe(
      'How /tea loads on a phone, measured in Chrome: 5 loads, the middle one told. A phone: a screen 412 by 823 pixels, a slow 4G network (every answer waits 563 ms and then comes at 1.5 Mbit/s) and a processor slowed 4 times.',
    );
    expect(lines).toContain(
      '- LCP: The largest thing on the first screen was drawn after 1.9 s (1.7–2.4 s over 5 loads). Against the base 1.6 s: slower by 19%, more than the 10% allowed.',
    );
    expect(lines).toContain(
      '- FCP: The first text or picture was drawn after 1.5 s (1.5 s over 5 loads). Against the base 1.6 s: faster by 6% (some loads of the two overlap, so this may not hold).',
    );
    expect(lines).toContain(
      'The largest thing on the first screen: <img#hero>, the picture /hero.png, 480 by 300 pixels. In 1 of 5 loads another element was the largest.',
    );
    expect(lines).toContain('Selector: #hero. Where: src/Hero.tsx, line 12.');
    expect(lines).toContain(
      '- <p.lead> “Picked in May” moved 110 pixels down, in 2 moves. Selector: body > p. Where: no file is known.',
    );
    expect(lines).toContain('- An element that has left the page since changed its size. Where: no file is known.');
    expect(lines).toContain('The longest stretches a script held the page for: 500 ms at 2.0 s, 80 ms at 900 ms.');
    expect(lines).toContain(
      "The page weighed 1.2 MB in 6 requests; the base's page 481 KB in 5: the page itself 1 KB in 1, scripts 29 KB in 1, pictures 451 KB in 2, fonts 755 KB in 1, everything else 262 bytes in 1.",
    );
    // The causes come without the marks that show names as code, each with the things it is about.
    expect(lines).toContain(
      '- A picture has no width and height, so the page keeps no room for it and what stands below moves when it comes.',
    );
    expect(lines).toContain('  - /hero.png, 423 KB, new with this task');
    expect(lines).toContain('  - /hero.png, 423 KB, as before');
    expect(lines).toContain('  - /far.png');
    expect(lines).toContain('  - and 3 more');
    expect(lines).toContain('Mended by this task (the base does these, the task does not):');
    expect(lines).toContain('  - /old.js, 9 KB');
    expect(lines.at(-1)).toBe('The server answered 404 for this page: what was measured is the page of that answer.');

    // Without a base a number is said against the thresholds; loads that disagree are said to.
    const alone = read((raw) => {
      raw.base.state = 'none';
      for (const metric of Object.values(raw.metrics)) Object.assign(metric, { base: null, against: null });
      raw.metrics.tbt.steady = false;
    });
    const told = speedForAgent(alone, '/work/shop', {}).text.split('\n');
    expect(told).toContain(
      '- TBT: Scripts kept the page from answering for 450 ms (430–470 ms, the loads disagree). Needs work: Lighthouse calls up to 200 ms good and more than 600 ms poor.',
    );
    expect(speedForAgent(readSpeed({ path: '/' })!, '/work/shop', {}).title).toBe(
      'Speed of /, Mobile: no number could be measured',
    );
  });

  it('writes a task from a measurement, with what done means', () => {
    const made = taskFromSpeed(read(), '/work/shop', {});
    expect(made.title).toBe('Make /tea load as it did on the base: LCP 1.9 s, CLS 0.07, TBT 450 ms');
    const lines = made.text.split('\n');
    expect(lines.slice(-8)).toEqual([
      'Done when:',
      '- vitals "/tea" mobile: LCP not slower than the base by more than 10 %, CLS not worse than the base by more than 10 %, TBT not slower than the base by more than 10 %',
      "- LCP of /tea is not worse than the base's by more than 10%, measured the same way (now 1.9 s, the base 1.6 s)",
      "- CLS of /tea is not worse than the base's by more than 10%, measured the same way (now 0.07, the base 0)",
      "- TBT of /tea is not worse than the base's by more than 10%, measured the same way (now 450 ms, the base 10 ms)",
      '- the page looks and works as it did',
      '',
      'The editor checks the first line of “Done when” itself: it is a check in Checks of this task.',
    ]);
    expect(lines).toContain('Everything above was measured, not guessed.');

    // Without a base the task is about what Google does not call good.
    const alone = read((raw) => {
      raw.base.state = 'none';
      for (const metric of Object.values(raw.metrics)) Object.assign(metric, { base: null, against: null });
    });
    const plain = taskFromSpeed(alone, '/work/shop', {});
    expect(plain.title).toBe('Make /tea load faster: TBT 450 ms');
    expect(plain.text).toContain(
      'Done when:\n- vitals "/tea" mobile: TBT ≤ 200 ms\n- TBT of /tea is 200 ms or less, measured the same way (now 450 ms)',
    );
    // With nothing to mend the task still says what done means.
    const fine = read((raw) => {
      raw.base.state = 'none';
      for (const metric of Object.values(raw.metrics))
        Object.assign(metric, { base: null, against: null, rating: 'good' });
    });
    const kept = taskFromSpeed(fine, '/work/shop', {});
    expect(kept.title).toBe('Make /tea load faster');
    expect(kept.text).toContain('- the numbers above are better, measured the same way');
    // Nothing is over and nothing is poor: there is no number to hold the page to.
    expect(kept.text).not.toContain('vitals "');
  });

  it('reads the middle load on a line of time, and nothing it did not say', () => {
    const line = read().timeline!;
    expect(line).toMatchObject({ firstPaint: 1500, largest: 1900, end: 2500, untimed: 1, blocking: 450, shift: 0.07 });
    expect(line.requests.map((one) => [one.name, one.start, one.end, one.against])).toEqual([
      ['/tea', 0, 600, 'before'],
      ['/hero.png', 700, 1850, 'before'],
      ['/policy.json', 1650, 2170, 'new'],
      // An end before the start is the start; a word that is not one is nothing.
      ['/gone.css', 620, 620, null],
    ]);
    expect(line.shifts).toEqual([{ time: 2300, value: 0.07 }]);
    expect(line.tasks).toEqual([{ start: 2000, duration: 500 }]);
    expect(read().base.timeline).toMatchObject({ largest: 1600, requests: [], shifts: [{ time: 1760, value: 0.02 }] });
    // A core that lays no line gives none, and the moments it did not name are none.
    expect(readSpeed({ path: '/' })!.timeline).toBeNull();
    expect(read((raw) => Object.assign(raw.timeline, { largest: null, blocking: 'x' })).timeline).toMatchObject({
      largest: null,
      blocking: null,
    });
  });

  it('names the number to look at first, with what is known of it', () => {
    // The page blocks: worse than allowed and needing work beats being worse than allowed alone.
    const slow = speedFinding(read());
    expect(slow.tone).toBe('needs');
    expect(slow.title).toBe('Scripts keep the page from answering for 450 ms');
    expect(slow.text).toBe(
      'Needs work: Lighthouse calls up to 200 ms good and more than 600 ms poor. TBT 450 ms, the base 10 ms: 45 times slower, more than the 10% allowed. The longest stretch was 500 ms, at 2.0 s.',
    );

    // What moved: the moment of the largest shift, with everything that moved in it.
    const moving = read((raw) => {
      raw.metrics.cls.rating = 'needs';
      raw.metrics.tbt.rating = 'good';
    });
    expect(shiftMoment(moving.shifted)).toMatchObject({ at: 2300 });
    expect(shiftMoment(moving.shifted)!.moved).toHaveLength(2);
    expect(speedFinding(moving).title).toBe('At 2.3 s 2 things moved 110 pixels down');
    expect(speedFinding(moving).text).toContain('CLS 0.07, the base 0: moves more, where the base had none.');
    const one = read((raw) => {
      raw.metrics.cls.rating = 'needs';
      raw.metrics.tbt.rating = 'good';
      raw.shifted = raw.shifted.slice(1);
    });
    expect(speedFinding(one).title).toBe('At 2.3 s <img#hero> moved 110 pixels down');
    const apart = read((raw) => {
      raw.metrics.cls.rating = 'needs';
      raw.metrics.tbt.rating = 'good';
      raw.shifted[1].moved = [0, 40];
    });
    expect(speedFinding(apart).title).toBe('At 2.3 s 2 things moved by themselves');

    // A poor number is said first, with the element it is about, and in red.
    const poor = read((raw) => {
      Object.assign(raw.metrics.lcp, { median: 5400, rating: 'poor', against: null, base: null });
    });
    expect(speedFinding(poor)).toMatchObject({
      tone: 'bad',
      title: 'The largest thing on the first screen, <img#hero>, is drawn after 5.4 s',
      text: 'Poor: Google calls up to 2.5 s good and more than 4.0 s poor.',
    });

    // Nothing to look at: said so, and whether the base was asked.
    const fine = read((raw) => {
      for (const metric of Object.values(raw.metrics)) Object.assign(metric, { rating: 'good' });
      for (const metric of Object.values(raw.metrics)) if (metric.against) metric.against.over = false;
    });
    expect(speedFinding(fine)).toEqual({
      tone: 'good',
      title: 'Every number is good, and none is worse than the base allows',
      text: 'By the thresholds Google publishes, and within the 10% the task may be worse than the base.',
    });
    const alone = read((raw) => {
      raw.base.state = 'none';
      for (const metric of Object.values(raw.metrics))
        Object.assign(metric, { rating: 'good', base: null, against: null });
    });
    expect(speedFinding(alone).title).toBe('Every number is good');
    expect(speedFinding(alone).text).toContain('No base is known');
    const blank = read((raw) => {
      (raw.metrics as Record<string, unknown>).lcp = null;
      (raw.metrics as Record<string, unknown>).fcp = null;
    });
    expect(speedFinding(blank).title).toBe('The page drew nothing the browser counts');
    // Loads that disagree say that the word may not hold.
    const unsteady = read((raw) => {
      raw.metrics.tbt.steady = false;
    });
    expect(speedFinding(unsteady).text).toContain('The loads disagree, so this may not hold.');
  });

  it('says each number on its tile in words', () => {
    expect(`${valueWords('lcp', 1900)} ${METRIC_WORDS.lcp.what}`).toBe(
      '1.9 s until the largest thing on the first screen was drawn',
    );
    expect(`${valueWords('tbt', 450)} ${METRIC_WORDS.tbt.what}`).toBe(
      '450 ms for which scripts kept the page from answering',
    );
    expect(briefLine(read())).toBe('5 loads in Chrome, in turns with the base');
    expect(briefLine(read((raw) => Object.assign(raw, { loads: 2, stopped: true, base: { state: 'none' } })))).toBe(
      '2 loads, of the 5 asked for in Chrome',
    );
  });

  it('lays the line of time out in steps a person reads at a glance', () => {
    expect(lineScale(2500)).toEqual({ end: 2500, ticks: [0, 500, 1000, 1500, 2000, 2500] });
    expect(lineScale(2501).end).toBe(3000);
    expect(lineScale(640)).toEqual({ end: 800, ticks: [0, 200, 400, 600, 800] });
    expect(lineScale(0).end).toBe(100);
    expect(lineScale(45_000).ticks).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000]);
    expect(lineScale(400_000).ticks.length).toBeLessThanOrEqual(7);
    expect([tickWords(0, 3000), tickWords(500, 3000), tickWords(1000, 3000), tickWords(2500, 3000)]).toEqual([
      '0',
      '0.5 s',
      '1 s',
      '2.5 s',
    ]);
    expect(tickWords(200, 800)).toBe('200 ms');
    expect([lineAt(750, 3000), lineAt(-5, 3000), lineAt(4000, 3000), lineAt(5, 0)]).toEqual([25, 0, 100, 0]);
  });

  it('shows the page, what is new, what failed and the longest when not every request fits', () => {
    const request = (name: string, start: number, end: number, more: Partial<LineRequest> = {}): LineRequest => ({
      name,
      kind: 'script',
      start,
      end,
      bytes: 100,
      status: 200,
      failed: false,
      against: 'before',
      ...more,
    });
    const line: Timeline = {
      ...read().timeline!,
      requests: [
        request('/tea', 0, 600, { kind: 'document' }),
        ...Array.from({ length: 10 }, (_, at) => request(`/src/m${at}.ts`, 600 + at, 640 + at * 10)),
        request('/missing.css', 650, 700, { status: 404 }),
        request('/slow.js', 700, 1900),
        request('/policy.json', 1650, 2170, { kind: 'other', against: 'new' }),
      ],
      more: 3,
    };
    const { rows, hidden } = lineRows(line, 5);
    expect(rows.map((one) => one.name)).toEqual(['/tea', '/src/m9.ts', '/missing.css', '/slow.js', '/policy.json']);
    expect(hidden).toBe(14 - 5 + 3);
    // When all fit, all are shown, and only those past what the core lays on the line are hidden.
    expect(lineRows(line, 20)).toEqual({ rows: line.requests, hidden: 3 });
  });

  it('puts the words above the line in rows that keep out of each other', () => {
    const line = read().timeline!;
    const marks = lineMarks(line, 3000, 600);
    expect(marks.map((mark) => [mark.kind, mark.label, mark.lane])).toEqual([
      ['fcp', 'FCP 1.5 s', 0],
      // 1.9 s stands 80 pixels after 1.5 s: room enough beside it.
      ['lcp', 'LCP 1.9 s', 0],
      // The words of the shift are longer, and would run into those of LCP.
      ['shift', 'Shift 0.07 · 2.3 s', 1],
    ]);
    // On a narrow line the same moments crowd, and the later ones go a row down.
    expect(lineMarks(line, 3000, 200).map((mark) => mark.lane)).toEqual([0, 1, 2]);
    // A load that moved nothing has no shift to name, and one that drew nothing no paints.
    const still = { ...line, firstPaint: null, largest: null, shifts: [{ time: 900, value: 0 }] };
    expect(lineMarks(still, 3000, 600)).toEqual([]);
  });

  it('asks the agent to fix what is worse than the base allows, with everything that was measured', () => {
    const result = read();
    expect(speedToMend(result)).toBe(true);
    const prompt = speedFixPrompt(result, '/work/shop', {});
    expect(prompt.split('\n').slice(0, 3)).toEqual([
      "/tea loads worse on a phone than it does on the base: LCP 1.9 s, CLS 0.07, TBT 450 ms. Find out why and fix it, so that no number is worse than the base's by more than 10%.",
      'Keep the page looking and working as it does. Everything below was measured, not guessed.',
      '',
    ]);
    expect(prompt).toContain('- TBT: Scripts kept the page from answering for 450 ms');
    const alone = read((raw) => {
      raw.base.state = 'none';
      for (const metric of Object.values(raw.metrics)) Object.assign(metric, { base: null, against: null });
    });
    expect(speedFixPrompt(alone, '/work/shop', {})).toMatch(
      /^\/tea loads slowly on a phone: TBT 450 ms\. Find out why and fix it, so that each of these is good by the thresholds Google publishes\./,
    );
    const fine = read((raw) => {
      raw.base.state = 'none';
      for (const metric of Object.values(raw.metrics))
        Object.assign(metric, { base: null, against: null, rating: 'good' });
    });
    expect(speedToMend(fine)).toBe(false);
  });
});
