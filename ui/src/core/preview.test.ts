import { describe, expect, it } from 'vitest';
import {
  BEZEL,
  canOpen,
  componentLabel,
  defaultSettings,
  describeDrawing,
  describePicked,
  describePointed,
  buildLine,
  buildWords,
  builtAgo,
  deviceKeys,
  deviceSetup,
  deviceName,
  deviceWords,
  readBuilds,
  elementName,
  FRAME_HEAD,
  frameHeight,
  frameLabel,
  GAP,
  joinAddress,
  layoutFrames,
  listed,
  markLabel,
  MIN_FRAME_HEIGHT,
  MIN_ROW_SCALE,
  parseWidth,
  readDevices,
  touchOn,
  readElement,
  readSettings,
  readShots,
  readThemeReport,
  scaleLabel,
  SHOT_IS_FRESH,
  shotDone,
  shotName,
  shotPlan,
  shotRefusal,
  shotWords,
  sizeLabel,
  sourceLabel,
  sourcePath,
  splitAddress,
  themeNote,
  themeOf,
  type Drawing,
  type PickedElement,
} from './preview';

const element = (over: Partial<PickedElement> = {}): PickedElement => ({
  tag: 'button',
  id: 'submit',
  classes: [],
  role: null,
  text: 'Try again in 42 s',
  width: 280,
  height: 46,
  disabled: true,
  selector: '#submit',
  components: ['LoginPage', 'LoginForm', 'SubmitButton'],
  file: '/work/shop/src/components/LoginForm.tsx',
  line: 42,
  column: 7,
  from: 'react',
  nearby: false,
  ...over,
});

/** How wide a row of frames is on screen at a scale: the gaps between frames do not shrink. */
const rowWidth = (widths: number[], scale: number) =>
  widths.reduce((sum, width) => sum + (width + 2 * BEZEL) * scale, 0) + GAP * (widths.length - 1);

describe('widths and their names', () => {
  it('names a width after the device that is about that wide', () => {
    expect([320, 414, 768, 1024, 1200, 1600, 2560].map(deviceName)).toEqual([
      'Phone',
      'Phone',
      'Tablet',
      'Laptop',
      'Desktop',
      'Wide',
      'Wide',
    ]);
    expect(frameLabel(320)).toBe('phone 320');
    expect(frameLabel(768)).toBe('tablet 768');
  });

  it('reads a width the user typed, and refuses what cannot be shown', () => {
    expect(parseWidth('414')).toBe(414);
    expect(parseWidth(' 1366px ')).toBe(1366);
    expect(parseWidth('199')).toBeNull();
    expect(parseWidth('3841')).toBeNull();
    expect(parseWidth('4e2')).toBeNull();
    expect(parseWidth('wide')).toBeNull();
    expect(parseWidth('')).toBeNull();
    expect(parseWidth('-320')).toBeNull();
  });
});

describe('laying out the frames', () => {
  it('shows the frames at full size when there is room', () => {
    expect(layoutFrames([320, 768], 2000)).toEqual({ scale: 1, rows: [[320, 768]] });
    expect(layoutFrames([], 1000)).toEqual({ scale: 1, rows: [] });
  });

  it('scales one row down just enough to fit, as in the mockup', () => {
    // Phone and tablet with their bezels need 1128 pixels and one gap of 24.
    const { scale, rows } = layoutFrames([320, 768], 930);
    expect(rows).toEqual([[320, 768]]);
    expect(scale).toBeCloseTo((930 - GAP) / 1128, 5);
    expect(rowWidth([320, 768], scale)).toBeCloseTo(930, 5);
    expect(scaleLabel(scale)).toBe('Shown at 80%');
  });

  it('never lets a row be wider than the stage, whatever is chosen', () => {
    const choices = [[320], [1600], [320, 768], [320, 768, 1024], [320, 414, 768, 1024, 1200, 1600], [3840, 3840]];
    for (const widths of choices) {
      for (const available of [240, 500, 760, 1028, 1500, 2600]) {
        const { scale, rows } = layoutFrames(widths, available);
        expect(scale).toBeGreaterThan(0);
        expect(scale).toBeLessThanOrEqual(1);
        expect(rows.flat()).toEqual(widths);
        for (const row of rows) {
          // A row of one frame fits by the scale alone; a longer one was packed to fit.
          expect(rowWidth(row, scale)).toBeLessThanOrEqual(available + 0.001);
        }
      }
    }
  });

  it('wraps to more rows rather than draw pages too small to read', () => {
    const all = [320, 768, 1024, 1200, 1600];
    const { scale, rows } = layoutFrames(all, 1028);
    expect(scale).toBe(MIN_ROW_SCALE);
    expect(rows).toEqual([
      [320, 768, 1024],
      [1200, 1600],
    ]);
    // Three of them still fit in one row above that scale.
    expect(layoutFrames([320, 768, 1024], 1028).rows).toHaveLength(1);
    expect(layoutFrames([320, 768, 1024], 1028).scale).toBeGreaterThan(MIN_ROW_SCALE);
  });

  it('scales a frame that is wider than the stage to fit by itself, however small that is', () => {
    const { scale, rows } = layoutFrames([320, 1600], 400);
    expect(rows).toEqual([[320], [1600]]);
    expect(scale).toBeCloseTo(400 / 1620, 5);
    expect(layoutFrames([1600], 400)).toEqual({ scale: 400 / 1620, rows: [[1600]] });
  });

  it('makes a page as tall as the stage allows, and never shorter than a small phone', () => {
    // One row: the frame's heading and the page's bezel come off, the rest is the page, undone by the scale.
    expect(frameHeight(700, 1, 1)).toBe(700 - FRAME_HEAD - 2 * BEZEL);
    expect(frameHeight(700, 1, 0.5)).toBe((700 - FRAME_HEAD) / 0.5 - 2 * BEZEL);
    // Two rows share the height; a third row does not make them smaller still.
    expect(frameHeight(700, 2, 0.5)).toBe(Math.floor(((700 - GAP) / 2 - FRAME_HEAD) / 0.5) - 2 * BEZEL);
    expect(frameHeight(700, 5, 0.5)).toBe(frameHeight(700, 2, 0.5));
    expect(frameHeight(200, 1, 1)).toBe(MIN_FRAME_HEIGHT);
    expect(frameHeight(0, 0, 1)).toBe(MIN_FRAME_HEIGHT);
  });
});

describe('the address', () => {
  it('splits what was typed into the app and the page', () => {
    expect(splitAddress('localhost:3000')).toEqual({ target: 'localhost:3000', path: '/' });
    expect(splitAddress(' http://localhost:5173/login?next=1#top ')).toEqual({
      target: 'localhost:5173',
      path: '/login?next=1#top',
    });
    expect(splitAddress('127.0.0.1:8000/')).toEqual({ target: '127.0.0.1:8000', path: '/' });
    expect(splitAddress('[::1]:4000/a')).toEqual({ target: '[::1]:4000', path: '/a' });
    expect(splitAddress('localhost:3000?tab=2')).toEqual({ target: 'localhost:3000', path: '/?tab=2' });
    expect(splitAddress('')).toBeNull();
    expect(splitAddress('   ')).toBeNull();
    expect(splitAddress('http://')).toBeNull();
  });

  it('passes an address the core will refuse on as it is, so the core can say why', () => {
    expect(splitAddress('https://localhost:3000/x')).toEqual({ target: 'https://localhost:3000', path: '/x' });
    expect(splitAddress('example.com/login')).toEqual({ target: 'example.com', path: '/login' });
  });

  it('shows the page only when it is not the first one', () => {
    expect(joinAddress('localhost:3000', '/')).toBe('localhost:3000');
    expect(joinAddress('localhost:3000', '/login')).toBe('localhost:3000/login');
  });
});

describe('what is remembered per task', () => {
  it('starts with phone and tablet in the light theme, following the dev server', () => {
    expect(defaultSettings()).toEqual({
      address: null,
      widths: [320, 768],
      custom: [],
      theme: 'light',
      themes: {},
      devices: [],
    });
    expect(readSettings(null)).toEqual(defaultSettings());
    expect(readSettings('dark')).toEqual(defaultSettings());
  });

  it('takes what was stored and leaves out what makes no sense', () => {
    const settings = readSettings({
      address: ' localhost:5173/login ',
      widths: [768, 320, 414, 999, 'wide', 320],
      custom: [414, 414, 1024, 50, 2000],
      theme: 'dark',
      themes: { 320: 'light', 768: 'blue', nonsense: 'dark', 'ios:AAAA': 'dark' },
      extra: true,
    });
    expect(settings).toEqual({
      address: 'localhost:5173/login',
      // 999 is neither a preset nor one of the user's own widths.
      widths: [320, 414, 768],
      // 1024 is a preset already, 50 is too narrow.
      custom: [414, 2000],
      theme: 'dark',
      // A device that looks its own way keeps its look by its key.
      themes: { '320': 'light', 'ios:AAAA': 'dark' },
      // The devices are read by the Devices bar.
      devices: [],
    });
    expect(readSettings({ widths: [] }).widths).toEqual([]);
    expect(readSettings({ address: '  ' }).address).toBeNull();
  });

  it('gives a frame its own theme when it has one, else the theme for all', () => {
    const settings = { ...defaultSettings(), theme: 'dark' as const, themes: { '320': 'light' as const } };
    expect(themeOf(settings, 320)).toBe('light');
    expect(themeOf(settings, 768)).toBe('dark');
  });
});

describe('what a page says about an element', () => {
  it('is read with care: a page can send anything', () => {
    const read = readElement({
      tag: 'BUTTON',
      id: 'submit',
      classes: ['a', 'b', 'c', 'd', 7],
      text: 'x'.repeat(500),
      width: 280.4,
      height: 46,
      disabled: true,
      selector: '#submit',
      components: ['LoginForm', null, 'SubmitButton'],
      file: 'src/LoginForm.tsx',
      line: 42,
      column: 0,
      from: 'angular',
      nearby: 'yes',
    });
    expect(read).toMatchObject({
      tag: 'button',
      classes: ['a', 'b', 'c'],
      width: 280,
      components: ['LoginForm', 'SubmitButton'],
      file: 'src/LoginForm.tsx',
      line: 42,
      column: null,
      from: null,
      nearby: false,
    });
    expect(read!.text).toHaveLength(120);
    expect(readElement(null)).toBeNull();
    expect(readElement({ tag: 'p' })).toBeNull();
    expect(readElement({ tag: 'p', selector: '' })).toBeNull();
    expect(readElement('button')).toBeNull();
  });

  it('names the file from the task folder, whichever way the build tool wrote it', () => {
    expect(sourcePath('/work/shop/src/components/LoginForm.tsx', '/work/shop')).toBe('src/components/LoginForm.tsx');
    expect(sourcePath('/work/shop/src/a.ts', '/work/shop/')).toBe('src/a.ts');
    expect(sourcePath('C:\\work\\shop\\src\\a.ts', 'C:\\work\\shop')).toBe('src/a.ts');
    expect(sourcePath('./src/a.ts', '/work/shop')).toBe('src/a.ts');
    expect(sourcePath('src/a.ts', '/work/shop')).toBe('src/a.ts');
    // A file of another folder keeps its whole path, and is not offered to the editor.
    expect(sourcePath('/work/shop-old/src/a.ts', '/work/shop')).toBe('/work/shop-old/src/a.ts');
    expect(canOpen('src/a.ts')).toBe(true);
    expect(canOpen('/work/shop-old/src/a.ts')).toBe(false);
    expect(canOpen('C:/work/a.ts')).toBe(false);
    expect(canOpen('../secrets.txt')).toBe(false);
    expect(canOpen('')).toBe(false);
  });

  it('puts the component, the file and the size into the words of the mockup', () => {
    const picked = element();
    expect(componentLabel(picked)).toBe('LoginPage › LoginForm › SubmitButton');
    expect(sourceLabel(picked, '/work/shop')).toBe('src/components/LoginForm.tsx, line 42');
    expect(sizeLabel(picked)).toBe('280 by 46, disabled');
    expect(elementName(picked)).toBe('SubmitButton');
    expect(markLabel(picked)).toBe('SubmitButton · LoginForm.tsx:42');

    const plain = element({ components: [], file: null, line: null, disabled: false, from: null });
    expect(componentLabel(plain)).toBeNull();
    expect(sourceLabel(plain, '/work/shop')).toBeNull();
    expect(sizeLabel(plain)).toBe('280 by 46');
    expect(elementName(plain)).toBe('<button>');
    expect(markLabel(plain)).toBe('button#submit');
    expect(markLabel(element({ components: [], file: null, id: null, classes: ['primary', 'wide'] }))).toBe(
      'button.primary',
    );
    expect(markLabel(element({ components: [], file: null, id: null }))).toBe('button');
    // Vue names the file without a line; a file of an element around the pick is not the pick's own.
    expect(sourceLabel(element({ file: 'src/Login.vue', line: null }), '/work/shop')).toBe('src/Login.vue');
    expect(markLabel(element({ nearby: true }))).toBe('SubmitButton');
  });
});

describe('what the agent is told', () => {
  it('describes a picked element by what it is, how to find it and where it was written', () => {
    expect(describePicked({ element: element(), width: 320 }, '/work/shop')).toBe(
      [
        'About an element picked in the preview at 320 wide (phone):',
        '- it is a <button> that reads "Try again in 42 s", 280 by 46, disabled',
        '- selector: `#submit`',
        '- component: LoginPage › LoginForm › SubmitButton',
        '- source: `src/components/LoginForm.tsx`, line 42',
      ].join('\n'),
    );
  });

  it('says that no file is known rather than guess one', () => {
    const plain = element({
      components: [],
      file: null,
      line: null,
      text: '',
      disabled: false,
      selector: 'body > main > div',
    });
    const told = describePicked({ element: plain, width: 768 }, '/work/shop');
    expect(told).toBe(
      [
        'About an element picked in the preview at 768 wide (tablet):',
        '- it is a <button>, 280 by 46',
        '- selector: `body > main > div`',
        '- source: no file is known',
      ].join('\n'),
    );
    // The file of an element around the pick is told as exactly that.
    const near = describePicked({ element: element({ nearby: true }), width: 320 }, '/work/shop');
    expect(near).toContain(
      '- source: no file is known for the element itself; it is inside `src/components/LoginForm.tsx`, line 42',
    );
  });

  it('describes a drawing in words, with the user’s note', () => {
    const alert = element({
      tag: 'p',
      text: 'Too many attempts.',
      selector: 'body > p',
      components: [],
      file: null,
      line: null,
    });
    const drawing: Drawing = { n: 1, width: 320, d: 'M0 0 L10 10', element: alert, note: ' Too close to the title ' };
    expect(describeDrawing(drawing, '/work/shop')).toBe(
      [
        'The user marked the area around the <p> that reads "Too many attempts." at 320 wide (drawing 1). Their note: "Too close to the title".',
        '- selector: `body > p`',
        '- source: no file is known',
      ].join('\n'),
    );
    expect(describeDrawing({ ...drawing, n: 2, element: null, note: '' }, '/work/shop')).toBe(
      'The user marked an area of the page at 320 wide (drawing 2); no element was under it.',
    );
  });

  it('puts the pick first, then each drawing, and nothing when nothing was pointed at', () => {
    const drawing: Drawing = { n: 1, width: 768, d: 'M0 0', element: null, note: '' };
    const told = describePointed({ element: element(), width: 320 }, [drawing], '/work/shop');
    expect(told.split('\n\n')).toHaveLength(2);
    expect(told.startsWith('About an element picked in the preview at 320 wide')).toBe(true);
    expect(told.endsWith('at 768 wide (drawing 1); no element was under it.')).toBe(true);
    expect(describePointed(null, [], '/work/shop')).toBe('');
  });
});

describe('what is said about a theme', () => {
  const report = (over: Record<string, unknown> = {}) =>
    readThemeReport({ theme: 'dark', how: 'browser', media: 2, schemes: 1, scripts: true, unreadable: 0, ...over });

  it('says nothing when the theme is simply shown', () => {
    expect(themeNote('dark', true, report())).toBeNull();
    expect(themeNote('dark', true, report({ how: 'rewritten' }))).toBeNull();
    // Before the page's script has spoken there is nothing to say yet.
    expect(themeNote('dark', false, null)).toBeNull();
  });

  it('never claims a theme the page has not confirmed', () => {
    expect(themeNote('dark', true, null)).toBe('Dark is not set on this page yet.');
    expect(themeNote('light', true, report())).toBe('Light is not set on this page yet.');
  });

  it('says what could not be changed when styles come from other sites', () => {
    expect(themeNote('dark', true, report({ how: 'rewritten', unreadable: 1 }))).toBe(
      'Dark is set, except in what comes from other sites: one style sheet could not be changed.',
    );
    expect(themeNote('dark', true, report({ how: 'rewritten', unreadable: 3 }))).toContain('3 style sheets');
    // Where the browser shows the theme by itself, sheets of other sites follow too.
    expect(themeNote('dark', true, report({ how: 'browser', unreadable: 3 }))).toBeNull();
  });

  it('says so when the page has nothing that depends on the theme', () => {
    expect(themeNote('dark', true, report({ media: 0, schemes: 0, scripts: false }))).toBe(
      'This page has no styles for Light and Dark, so it looks the same in both.',
    );
    expect(themeNote('dark', true, report({ media: 0, schemes: 0, scripts: true }))).toBeNull();
  });

  it('reads a report with care', () => {
    expect(readThemeReport(null)).toBeNull();
    expect(readThemeReport({ theme: 'blue', how: 'magic', media: -1, unreadable: '3' })).toEqual({
      theme: null,
      how: 'system',
      media: 0,
      schemes: 0,
      scripts: false,
      unreadable: 0,
    });
  });
});

describe('a screenshot of the page', () => {
  it('is named after its frame, as the mockup names it', () => {
    expect(shotName(320)).toBe('screenshot, phone 320.png');
    expect(shotName(1600)).toBe('screenshot, wide 1600.png');
  });

  it('is of the narrowest frames when the message has no room for all', () => {
    expect(shotPlan([768, 320], 5)).toEqual({ take: [320, 768], left: [] });
    expect(shotPlan([1600, 320, 1024, 768, 414, 1200], 5)).toEqual({
      take: [320, 414, 768, 1024, 1200],
      left: [1600],
    });
    expect(shotPlan([320, 768], 1)).toEqual({ take: [320], left: [768] });
    expect(shotPlan([320, 768], 0)).toEqual({ take: [], left: [320, 768] });
    expect(shotPlan([320], -2)).toEqual({ take: [], left: [320] });
  });

  it('says what it is, and what it is not, before it is taken', () => {
    expect(SHOT_IS_FRESH).toContain('loaded anew');
    expect(shotWords([320, 768], 5, 5)).toBe(`A screenshot of phone 320 and tablet 768. ${SHOT_IS_FRESH}`);
    expect(shotWords([320], 5, 5)).toBe(`A screenshot of phone 320. ${SHOT_IS_FRESH}`);
    expect(shotWords([320, 768, 1024], 2, 5)).toBe(
      `A screenshot of phone 320 and tablet 768 only: a message takes 5 pictures at most. ${SHOT_IS_FRESH}`,
    );
    expect(shotWords([320, 768], 0, 5)).toBe(
      'A message takes 5 pictures at most. Leave one out to make room for a screenshot.',
    );
  });

  it('says what came of it: which frames, with which browser, what did not fit and what was still loading', () => {
    expect(shotDone([320], [], [], 'Chrome', 5)).toBe(
      'A screenshot is in your message: phone 320, loaded anew in Chrome.',
    );
    expect(shotDone([320, 768, 1024], [1600], [768], 'Edge', 5)).toBe(
      '3 screenshots are in your message: phone 320, tablet 768 and laptop 1024, loaded anew in Edge. ' +
        'wide 1600 did not fit: a message takes 5 pictures at most. ' +
        'The page was still loading on tablet 768 when its picture was taken.',
    );
  });

  it('is refused for the same reasons as any picture, and for want of a browser', () => {
    const ready = { tool: { browser: 'Chrome', needs: null }, takesPictures: true, agentName: 'Codex' };
    expect(shotRefusal(ready)).toBeNull();
    expect(shotRefusal({ ...ready, takesPictures: false })).toBe('Codex does not take pictures');
    expect(shotRefusal({ ...ready, tool: null })).toBe('Looking for a browser to take screenshots with.');
    const needs = 'A screenshot needs Chrome, Chromium or Edge on this computer.';
    expect(shotRefusal({ ...ready, tool: { browser: null, needs } })).toBe(needs);
    // A core that says nothing about what is needed still gets the sentence.
    expect(shotRefusal({ ...ready, tool: { browser: null, needs: null } })).toBe(needs);
  });

  it('reads what the core took with care', () => {
    expect(
      readShots([
        { width: 320, data: 'AAAA', stillLoading: true },
        { width: 768, data: 'BBBB' },
      ]),
    ).toEqual([
      { width: 320, data: 'AAAA', stillLoading: true },
      { width: 768, data: 'BBBB', stillLoading: false },
    ]);
    expect(readShots([{ width: 320 }, { data: 'AAAA' }, null, 'x'])).toEqual([]);
    expect(readShots(undefined)).toEqual([]);
  });

  it('lists names the way a sentence does', () => {
    expect(listed([])).toBe('');
    expect(listed(['a'])).toBe('a');
    expect(listed(['a', 'b'])).toBe('a and b');
    expect(listed(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('simulators and emulators', () => {
  it('reads the list of the core, and what is needed when there is none', () => {
    const found = readDevices({
      needs: null,
      devices: [
        { id: 'AAAA', key: 'AAAA', name: 'iPhone 17 Pro', system: 'iOS 27.0', state: 'off', family: 'iPhone' },
        { id: 'BBBB', name: 'Watch', system: 'watchOS 12.0', state: 'running', family: 'Apple Watch', browser: false },
        { id: 'emulator-5554', key: 'avd:Pixel_9', name: 'Pixel 9', state: 'running', usb: false },
        { id: 'R58', name: 'Phone', state: 'unauthorized', usb: true, note: 'Allow USB debugging on the phone.' },
        { name: 'No id' },
      ],
    });
    expect(found.needs).toBeNull();
    const common = { browser: true, usb: false, note: null };
    expect(found.devices).toEqual([
      { ...common, id: 'AAAA', key: 'AAAA', name: 'iPhone 17 Pro', system: 'iOS 27.0', state: 'off', family: 'iPhone' },
      {
        ...common,
        id: 'BBBB',
        key: 'BBBB',
        name: 'Watch',
        system: 'watchOS 12.0',
        state: 'running',
        family: 'Apple Watch',
        browser: false,
      },
      // An emulator is opened by its name in the Device Manager, which outlives its serial.
      {
        ...common,
        id: 'emulator-5554',
        key: 'avd:Pixel_9',
        name: 'Pixel 9',
        system: '',
        state: 'running',
        family: 'Android',
      },
      {
        ...common,
        id: 'R58',
        key: 'R58',
        name: 'Phone',
        system: '',
        state: 'starting',
        family: 'Android',
        usb: true,
        note: 'Allow USB debugging on the phone.',
      },
    ]);
    expect(readDevices({ needs: 'The iOS simulator needs Xcode on this Mac.', devices: [] })).toEqual({
      needs: 'The iOS simulator needs Xcode on this Mac.',
      devices: [],
    });
    // An answer that says nothing at all never leaves the tab empty.
    expect(readDevices(null)).toEqual({ needs: 'No device was found.', devices: [] });
  });

  it('reads the builds of a task and says how old each is', () => {
    const found = readBuilds({
      kind: 'ios',
      builds: [
        {
          path: '/t/build/Debug-iphonesimulator/Shop.app',
          name: 'Shop.app',
          where: 'build/Debug-iphonesimulator',
          builtAt: 1_000_000,
        },
        { path: '/t/out/app-debug.apk' },
        { name: 'No path.app' },
        null,
      ],
    });
    expect(found).toEqual([
      {
        path: '/t/build/Debug-iphonesimulator/Shop.app',
        name: 'Shop.app',
        where: 'build/Debug-iphonesimulator',
        builtAt: 1_000_000,
      },
      // What the core did not say is read from the path, and a time nobody knows is not made up.
      { path: '/t/out/app-debug.apk', name: 'app-debug.apk', where: '', builtAt: 0 },
    ]);
    expect(readBuilds(null)).toEqual([]);
    expect(readBuilds({ builds: 'none' })).toEqual([]);

    const minute = 60_000;
    expect(buildLine(found[0], 1_000_000 + 20_000)).toBe('build/Debug-iphonesimulator · built just now');
    expect(buildLine(found[0], 1_000_000 + 3 * minute)).toBe('build/Debug-iphonesimulator · built 3 min ago');
    expect(buildLine(found[0], 1_000_000 + 150 * minute)).toBe('build/Debug-iphonesimulator · built 2 h ago');
    expect(builtAgo(1_000_000, 1_000_000 + 25 * 60 * minute)).toBe('built 1 day ago');
    expect(builtAgo(1_000_000, 1_000_000 + 80 * 60 * minute)).toBe('built 3 days ago');
    // A clock that is a little behind the file does not make a build one of the future.
    expect(builtAgo(1_000_000, 999_000)).toBe('built just now');
    expect(buildLine(found[1], 5_000_000)).toBe('');
  });

  it('says what a build is, and how to make one', () => {
    expect(buildWords('ios').one).toBe('an app built for the simulator');
    expect(buildWords('android').one).toBe('an .apk');
    expect(buildWords('ios').none).toContain('Look again');
    expect(buildWords('android').none).toContain('./gradlew assembleDebug');
  });

  it('names each kind and the window where one taps', () => {
    expect(deviceWords('ios')).toEqual({ one: 'simulator', many: 'iOS simulators', window: 'the Simulator window' });
    expect(deviceWords('android').window).toBe("the emulator's own window");
  });
});

describe('a press on the picture of a device', () => {
  // The picture stands at 100, 50 on the page and is drawn 200 wide and 400 high.
  const box = { left: 100, top: 50, width: 200, height: 400 };

  it('is a tap where it was made, as parts of the screen', () => {
    expect(touchOn(box, { x: 200, y: 150 }, { x: 200, y: 150 })).toEqual({ what: 'tap', x: 0.5, y: 0.25 });
    // A hand is never quite still: a few pixels are still a tap, and it lands where the press began.
    expect(touchOn(box, { x: 200, y: 150 }, { x: 205, y: 154 })).toEqual({ what: 'tap', x: 0.5, y: 0.25 });
  });

  it('is a swipe when the pointer moved, from where it began to where it ended', () => {
    expect(touchOn(box, { x: 200, y: 350 }, { x: 200, y: 150 })).toEqual({
      what: 'swipe',
      x: 0.5,
      y: 0.75,
      x2: 0.5,
      y2: 0.25,
    });
    // A drag that ends outside the picture ends at its edge.
    expect(touchOn(box, { x: 150, y: 250 }, { x: 900, y: -40 })).toEqual({
      what: 'swipe',
      x: 0.25,
      y: 0.5,
      x2: 1,
      y2: 0,
    });
  });

  it('is nothing on a picture that has no size yet', () => {
    expect(touchOn({ left: 0, top: 0, width: 0, height: 0 }, { x: 1, y: 1 }, { x: 1, y: 1 })).toBeNull();
  });

  it('comes with the buttons the device has: an iPhone has only Home', () => {
    expect(deviceKeys('ios').map((one) => one.label)).toEqual(['Home']);
    expect(deviceKeys('android').map((one) => one.key)).toEqual(['back', 'home', 'recent']);
  });
});

describe('how to get a device when there is none', () => {
  const commands = (kind: 'ios' | 'android', needs: string) =>
    deviceSetup(kind, needs).flatMap((step) => (step.command ? [step.command] : []));

  it('reads from what the core says is missing', () => {
    const xcode = 'The iOS simulator needs Xcode on this Mac: install it from the App Store and open it once.';
    expect(deviceSetup('ios', xcode)[0]!.text).toContain('Install Xcode from the App Store');
    expect(commands('ios', xcode)).toEqual(['sudo xcode-select -s /Applications/Xcode.app/Contents/Developer']);
    // The core adds what xcrun said behind the sentence: the steps are the same.
    expect(deviceSetup('ios', `${xcode} (Asked for its simulators, xcrun said: unable to find utility.)`)).toHaveLength(
      3,
    );
    expect(
      commands('ios', 'Xcode has no iOS simulator yet: add one in Xcode under Window, Devices and Simulators.'),
    ).toEqual([]);
  });

  it('gives the whole way for Android when nothing is there, and only the rest when some of it is', () => {
    const adb =
      'The Android emulator needs adb, which comes with Android Studio (SDK Platform-Tools in its SDK Manager).';
    expect(commands('android', adb)).toEqual([
      'brew install --cask android-commandlinetools',
      'sdkmanager "platform-tools" "emulator"',
      'sdkmanager "system-images;android-35;google_apis;arm64-v8a"',
      'avdmanager create avd -n Pixel_7 -d pixel_7 -k "system-images;android-35;google_apis;arm64-v8a"',
    ]);
    const none = 'Android has no emulator yet: make one in the Device Manager of Android Studio.';
    expect(commands('android', none)).toEqual(commands('android', adb).slice(2));
    const off = 'No Android emulator is running: start one from the Device Manager of Android Studio.';
    expect(commands('android', off)).toEqual(['sdkmanager "emulator"']);
  });

  it('says nothing more about a sentence it does not know', () => {
    expect(deviceSetup('android', 'adb did not list the devices. It said: daemon not running')).toEqual([]);
    expect(deviceSetup('ios', null)).toEqual([]);
  });
});
