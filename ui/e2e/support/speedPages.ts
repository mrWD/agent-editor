import { expect, type Locator } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { unique, type App } from './app';
import type { Core } from './core';
import { Preview } from './previewPage';
import { APP_FILE } from './project';

/**
 * What the tests of the speed measurement share. No browser measures anything in them: the core
 * is given loads written beforehand (`AE_VITALS_STAND_IN`), as a browser would have reported
 * them, and does everything else itself: the middle of the loads, the spread, the comparison with
 * the base, the causes. The page in the frames is served by a server inside the test.
 */

/**
 * The page the frames show. A build plugin marked where its picture was written, as one does in
 * development; nothing marked its text.
 */
export const TEA_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Green tea from Uji, loose leaf</title>
</head>
<body>
<h1>Green tea</h1>
<img id="hero" src="/tea.png" alt="A field of tea" width="48" height="30" data-source="${APP_FILE}:9:3">
<p id="text">Picked in May on the slopes above the river.</p>
</body>
</html>
`;

/**
 * One load of the page, as a browser would report it. Times in milliseconds. `asks` is a request
 * more, made after the picture: one the base does not make, when only the task's loads have it.
 * `modules` adds as many small scripts, as a page a dev server serves asks for.
 */
export function load(
  largest: number,
  options: { shift?: number; blocks?: number; png?: boolean; asks?: string; modules?: number } = {},
) {
  const { shift = 0, blocks = 0, png = true, asks, modules = 0 } = options;
  return {
    status: 200,
    now: largest + 3000,
    quiet: true,
    viewport: { width: 412, height: 823 },
    firstByte: 570,
    firstPaint: largest - 200,
    largest: {
      time: largest,
      size: 144_000,
      url: '/hero.png',
      element: { tag: 'img', id: 'hero', text: 'A field of tea', width: 480, height: 300, selector: '#hero' },
    },
    shifts:
      shift > 0
        ? [
            {
              time: largest + 400,
              value: shift,
              sources: [
                { element: { tag: 'p', id: 'text', selector: '#text' }, from: { y: 414 }, to: { y: 524 } },
                // An element the page in the frames does not have: a banner only the measured page showed.
                { element: { tag: 'div', id: 'banner', selector: '#banner' }, from: { y: 0 }, to: { y: 110 } },
              ],
            },
          ]
        : [],
    tasks: blocks > 0 ? [{ start: largest + 100, duration: blocks }] : [],
    pictures: [{ url: '/hero.png', selector: '#hero', room: !png, top: 90, width: 480, height: 300 }],
    // When each went and came back, as the page's own clock told it.
    requests: [
      { url: '/tea', kind: 'document', mime: 'text/html', bytes: 1244, status: 200, start: 0, end: 600 },
      {
        url: '/hero.png',
        kind: 'picture',
        mime: png ? 'image/png' : 'image/webp',
        bytes: 812_000,
        status: 200,
        start: 700,
        end: largest - 50,
      },
      ...(asks
        ? [
            {
              url: asks,
              kind: 'other',
              mime: 'application/json',
              bytes: 300,
              status: 200,
              start: 900,
              end: largest + 400,
            },
          ]
        : []),
      ...Array.from({ length: modules }, (_, at) => ({
        url: `/src/part${at + 1}.ts`,
        kind: 'script',
        mime: 'text/javascript',
        bytes: 900,
        status: 200,
        start: 610 + at * 5,
        end: 640 + at * 5,
      })),
    ],
  };
}

/** The loads of a task whose page got slower: it blocks, it moves, and its picture has no room. */
export const SLOW = [
  load(1900, { shift: 0.07, blocks: 500 }),
  load(1880, { shift: 0.07, blocks: 480 }),
  load(1930, { shift: 0.07, blocks: 520 }),
];
/** The loads of the base: faster, still, and with a picture in a newer format. */
export const FAST = [load(1600, { png: false }), load(1580, { png: false }), load(1640, { png: false })];

/** Writes what the stand-in hands out: the loads of the task, those of the base, and how long each takes. */
export function setLoads(core: Core, loads: { task: unknown[]; base?: unknown[]; waitMs?: number }) {
  writeFileSync(path.join(core.root, 'vitals.json'), JSON.stringify(loads));
}

/** The speed measurement on screen: its button among the tools, and the panel the button opens. */
export class Speed {
  constructor(readonly preview: Preview) {}

  get button(): Locator {
    return this.preview.view.getByRole('group', { name: 'Tools' }).getByRole('button', { name: 'Speed' });
  }

  get panel(): Locator {
    return this.preview.view.getByRole('region', { name: 'Speed of the page' });
  }

  get headline(): Locator {
    return this.panel.getByRole('heading', { level: 2 });
  }

  /** What Measure does, said before it is pressed. */
  get says(): Locator {
    return this.panel.getByLabel('What Measure does');
  }

  get measure(): Locator {
    return this.panel.getByRole('button', { name: 'Measure' });
  }

  profile(name: 'Mobile' | 'Desktop'): Locator {
    return this.panel.getByRole('group', { name: 'What the page is measured as' }).getByRole('button', { name });
  }

  get loads(): Locator {
    return this.panel.getByLabel('Loads');
  }

  /** What a running measurement is doing. */
  get doing(): Locator {
    return this.panel.getByRole('status', { name: 'What the measurement is doing' });
  }

  get measured(): Locator {
    return this.panel.getByRole('status', { name: 'How it was measured' });
  }

  get against(): Locator {
    return this.panel.getByRole('status', { name: 'Against the base' });
  }

  /** The row of one number: "LCP", "CLS", "TBT", "FCP" or "TTFB". */
  number(short: string): Locator {
    return this.panel.getByRole('list', { name: 'The numbers' }).getByRole('listitem').filter({ hasText: short });
  }

  section(name: string): Locator {
    return this.panel.getByRole('region', { name, exact: true });
  }

  /** The marks at the head of a frame. */
  marks(frame: string): Locator {
    return this.preview.frame(frame).getByRole('group', { name: /^Speed of the page on / });
  }

  /** What is outlined in the page of a frame: the largest thing, or what moved. */
  outline(frame: string, kind: 'largest' | 'moved'): Locator {
    return this.preview.pageIn(frame).locator(`[data-ae-preview] #speed [data-speed="${kind}"]`);
  }

  /** Measures, and waits for the result to be on screen. */
  async run(headline: string | RegExp) {
    await this.measure.click();
    await expect(this.headline).toHaveText(headline, { timeout: 20_000 });
    await expect(this.measure).toBeVisible();
  }
}

/** A task with the Preview open on a page, and the Speed panel open. */
export async function openSpeed(
  app: App,
  folder: string,
  address: string,
): Promise<{ preview: Preview; speed: Speed; taskId: string }> {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder });
  await app.showView('Preview');
  const preview = new Preview(app);
  await preview.show(address);
  // The first page comes through a relay that is started for it; on a busy machine that takes a moment.
  await expect(preview.pageIn('Phone 320').getByText('Picked in May')).toBeVisible({ timeout: 20_000 });
  const speed = new Speed(preview);
  await speed.button.click();
  await expect(speed.panel).toBeVisible();
  return { preview, speed, taskId };
}
