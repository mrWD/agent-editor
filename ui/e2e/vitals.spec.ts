import AxeBuilder from '@axe-core/playwright';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { APP_FILE, expect, test } from './support/fixtures';
import { startSite, type Site } from './support/seoPages';
import { FAST, load, openSpeed, setLoads, SLOW, TEA_PAGE } from './support/speedPages';

/**
 * The speed of the page a task's Preview shows. Every test serves its own page, and closes it.
 * The loads are written beforehand (see `speedPages`): what is tried here is everything the editor
 * makes of them, from the press on Measure to the outline in the page.
 */
test.describe('The speed of a page in the Preview', () => {
  // One page is measured at a time in a core, and the loads are a file of the core: a core of its own for each test.
  test.use({ freshCore: true });
  const sites: Site[] = [];
  /** Starts a site that serves the page at /tea and is closed when the test ends. */
  const site = async () => {
    const started = await startSite((at) => (at === '/tea' ? TEA_PAGE : null));
    sites.push(started);
    return started;
  };
  test.afterEach(async () => {
    await Promise.all(sites.splice(0).map((one) => one.close()));
  });

  test('CWV-01 Measure loads the page several times and tells each number in words, with its spread and its rating', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW });
    const shop = await site();
    const { speed } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);

    // Before anything is measured: what Measure will do, and that the page is really loaded.
    await expect(speed.headline).toHaveText('The page was not measured yet');
    await expect(speed.says).toContainText(
      'Measure loads this page for real, in the browser without a window: 5 times and once more that is not counted, each time in a page that has seen nothing before. Whatever the page asks of other sites is asked too.',
    );
    await expect(speed.says).toContainText(
      'A phone: a screen 412 by 823 pixels, a slow 4G network (every answer waits 563 ms and then comes at 1.5 Mbit/s) and a processor slowed 4 times.',
    );
    await expect(speed.profile('Mobile')).toHaveAttribute('aria-pressed', 'true');
    await expect(speed.loads).toHaveValue('5');
    await expect(speed.marks('Phone 320')).toHaveCount(0);

    await speed.run('How /tea loads on a phone');
    await expect(speed.measured).toContainText(
      '5 loads in the browser. The middle load is told for each number, with the best and the worst. A load ends 2 s after the page has loaded and nothing it asked for is on its way, or after 45 s.',
    );
    await expect(speed.against).toContainText(
      'No base is known to compare with, so the numbers stand against the thresholds Google publishes.',
    );
    // Each number is said in words on its tile: its short name, the rating as a word, the value, what
    // it means and the spread of the loads.
    await expect(speed.number('LCP')).toHaveText(
      ['LCP', 'Good', '1.9 s', 'until the largest thing on the first screen was drawn', '1.9 s over 5 loads'].join(''),
    );
    await expect(speed.number('CLS')).toHaveText(
      ['CLS', 'Good', '0.07', 'of what moved by itself while the page loaded', '0.07 over 5 loads'].join(''),
    );
    await expect(speed.number('TBT')).toHaveText(
      ['TBT', 'Needs work', '450 ms', 'for which scripts kept the page from answering', '430–470 ms over 5 loads'].join(
        '',
      ),
    );
    await expect(speed.number('FCP')).toContainText('1.7 suntil the first text or picture was drawn');
    await expect(speed.number('TTFB')).toContainText('570 msuntil the first byte of the page came');
    // The whole sentence is the tile's title, as the agent gets it.
    await expect(speed.number('LCP')).toHaveAttribute(
      'title',
      'The largest thing on the first screen was drawn after 1.9 s',
    );
    await expect(speed.number('TBT').getByText('Needs work')).toHaveAttribute(
      'title',
      'Lighthouse calls up to 200 ms good and more than 600 ms poor.',
    );
    // Why there is no number for the delay of a tap.
    await expect(speed.panel).toContainText(
      'How long a real tap waits (INP) cannot be measured without a person who taps.',
    );

    // What the numbers are about: the largest thing, what moved, what held the page up, what it weighed.
    await expect(speed.section('The largest thing on the first screen')).toContainText(
      '<img#hero>, the picture /hero.png, 480 by 300 pixels.',
    );
    await expect(speed.section('What moved by itself').getByRole('listitem')).toHaveCount(2);
    await expect(speed.section('What moved by itself')).toContainText('<p#text> moved 110 pixels down');
    await expect(speed.panel).toContainText(
      'The longest stretches a script held the page for, of 1 longer than 50 ms: 500 ms at 2.0 s.',
    );
    const weight = speed.section('What the page weighed');
    await expect(weight).toContainText('794 KB in 2 requests, as it came over the network.');
    await expect(weight.getByRole('row', { name: /^Pictures/ })).toHaveText('Pictures1793 KB');
    // And the usual causes it shows, each with the thing it is about and its weight.
    const causes = speed.section('The usual causes').getByRole('list', { name: 'The usual causes' });
    await expect(causes.locator('> li')).toHaveCount(2);
    await expect(causes.locator('> li').nth(0)).toContainText(
      'A picture has no width and height, so the page keeps no room for it and what stands below moves when it comes./hero.png793 KB',
    );
    await expect(causes.locator('> li').nth(1)).toContainText('1 picture of 20 KB or more is a JPEG, a PNG or a GIF');

    // The marks at the head of the phone's frame: the three numbers, each with its rating for those who see no colour.
    const marks = speed.marks('Phone 320');
    await expect(marks.locator('.speed-mark')).toHaveText([
      'LCP 1.9 s, good',
      'CLS 0.07, good',
      'TBT 450 ms, needs work',
    ]);
    await expect(marks.locator('.speed-mark').nth(2)).toHaveAttribute('data-rating', 'needs');
    await expect(marks).toHaveAttribute('title', /^Measured as Mobile in the browser, not in this frame\./);
    // What was measured as a phone says nothing of a wider screen.
    await expect(speed.marks('Tablet 768')).toHaveCount(0);

    // The panel closes with the button; the marks stay, and so does the result when it opens again.
    await speed.button.click();
    await expect(speed.panel).toHaveCount(0);
    await expect(marks.locator('.speed-mark')).toHaveCount(3);
    await speed.button.click();
    await expect(speed.headline).toHaveText('How /tea loads on a phone');
  });

  test('CWV-02 the desktop is measured by itself, with as many loads as were asked, and marks the wider frames', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW });
    const shop = await site();
    const { speed } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await speed.run('How /tea loads on a phone');

    // Another profile is another measurement: what the phone came to says nothing of the desktop.
    await speed.profile('Desktop').click();
    await expect(speed.headline).toHaveText('The page was not measured yet');
    await expect(speed.says).toContainText(
      'A desktop: a screen 1350 by 940 pixels, the network and the processor as they are on this computer.',
    );
    await speed.loads.selectOption('3');
    await expect(speed.says).toContainText('3 times and once more that is not counted');
    setLoads(core, { task: [load(400), load(380), load(5200, { blocks: 900 })] });
    await speed.run('How /tea loads on a desktop');
    await expect(speed.measured).toContainText('3 loads in the browser.');
    // Loads that lie too far apart say so, instead of a middle that could be trusted.
    await expect(speed.number('LCP')).toContainText('400 msuntil the largest thing on the first screen was drawn');
    await expect(speed.number('LCP')).toContainText(
      'The loads disagree, 380 ms–5.2 s over 3 loads: too far apart to trust the middle one. Close what else keeps this computer busy, or load more times.',
    );
    // Nothing moved in these loads, and nothing is made of that.
    await expect(speed.number('CLS')).toHaveText(
      ['CLS', 'Good', '0', 'of what moved by itself while the page loaded', '0 over 3 loads'].join(''),
    );
    await expect(speed.section('What moved by itself')).toHaveCount(0);

    // Each kind of frame carries the numbers of its own profile.
    await expect(speed.marks('Tablet 768').locator('.speed-mark').first()).toHaveText('LCP 400 ms, good');
    await expect(speed.marks('Phone 320').locator('.speed-mark').first()).toHaveText('LCP 1.9 s, good');
    await speed.profile('Mobile').click();
    await expect(speed.headline).toHaveText('How /tea loads on a phone');

    // The marks are of the page that was measured: on another page of the app there are none.
    await speed.preview.show(`${shop.address}/cups`);
    await expect(speed.preview.pageIn('Phone 320').getByRole('heading', { name: 'Cups' })).toBeVisible();
    await expect(speed.headline).toHaveText('The page was not measured yet');
    await expect(speed.marks('Phone 320')).toHaveCount(0);
  });

  test('CWV-03 against the base each number says how much slower, and the allowance decides what is marked', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW, base: FAST });
    const shop = await site();
    const base = await site();
    const { speed, taskId } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await core.request('seo.set', { taskId, base: base.address });
    // The panel learns of a base that was given elsewhere when it is next opened.
    await speed.button.click();
    await speed.button.click();
    await expect(speed.says).toContainText('in turns with the same page of the base');

    await speed.run('How /tea loads on a phone');
    await expect(speed.against).toHaveText(
      `Loaded in turns with the same page of the base at ${base.address}: each number is compared with the base's and with nothing else. The task may be worse by 10%.`,
    );
    const lcp = speed.number('LCP');
    await expect(lcp).toContainText('the base 1.6 s: slower by 19%, more than the 10% allowed');
    await expect(lcp.locator('.speed-against')).toHaveAttribute('data-tone', 'bad');
    // A base that blocked for nothing and did not move has no share to be worse by.
    await expect(speed.number('TBT')).toContainText('the base 0 ms: slower, where the base had none');
    await expect(speed.number('CLS')).toContainText('the base 0: moves more, where the base had none');
    await expect(speed.number('TTFB')).toContainText('about the same as the base (570 ms)');
    await expect(speed.number('TTFB').locator('.speed-against')).toHaveAttribute('data-tone', 'same');
    // What the task brought is marked as new; the weight stands beside the base's.
    const causes = speed.section('The usual causes');
    await expect(causes.getByText('New with this task')).toHaveCount(2);
    await expect(speed.section('What the page weighed')).toContainText(
      "794 KB in 2 requests; the base's page 794 KB in 2, as it came over the network.",
    );

    // A wider allowance: the same loads are slower, and allowed.
    const kept = speed.panel.locator('details.seo-kept');
    await kept.locator('summary').click();
    await expect(kept).toContainText(`The base is at ${base.address}, as given under SEO.`);
    const allowance = kept.getByLabel('The task may be worse than the base by, in percent');
    await allowance.fill('25');
    await allowance.press('Tab');
    await speed.run('How /tea loads on a phone');
    await expect(lcp).toContainText('the base 1.6 s: slower by 19%, within the 25% allowed');
    await expect(lcp.locator('.speed-against')).toHaveAttribute('data-tone', 'allowed');
    await expect(speed.against).toContainText('The task may be worse by 25%.');

    // A base that the task mended against: what the base does and the task does not is listed.
    setLoads(core, { task: FAST, base: SLOW });
    await speed.run('How /tea loads on a phone');
    await expect(lcp).toContainText('the base 1.9 s: faster by 16%');
    await expect(lcp.locator('.speed-against')).toHaveAttribute('data-tone', 'good');
    await expect(speed.section('Mended by this task').getByText('Mended', { exact: true })).toHaveCount(2);
    await expect(speed.section('The usual causes')).toContainText('None of the usual ones was seen');

    // A base nothing answers at is said so, and the page is measured alone.
    setLoads(core, { task: SLOW, base: [] });
    await speed.run('How /tea loads on a phone');
    await expect(speed.against).toHaveText(
      `Nothing answers at ${base.address}, where the base should run, so the page was measured without it.`,
    );
    await expect(lcp.locator('.speed-against')).toHaveCount(0);
  });

  test('CWV-04 the largest thing and what moved lead to their place in the code, and are outlined in the page', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW });
    const shop = await site();
    const { preview, speed } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await speed.run('How /tea loads on a phone');

    // The picture was marked by the build with its file and line: the frames say so, as for a picked element.
    const largest = speed.section('The largest thing on the first screen');
    await expect(largest).toContainText(`${APP_FILE}, line 9`);
    // Nothing marked the text: no place is made up for it.
    const moved = speed.section('What moved by itself').getByRole('listitem');
    await expect(moved.nth(0)).toContainText('No file is known');
    await expect(moved.nth(0).getByRole('button', { name: 'Open in code' })).toHaveCount(0);
    // The banner was only in the page that was measured: the pages in the frames do not have it.
    await expect(moved.nth(1)).toContainText('<div#banner> moved 110 pixels down');
    await expect(moved.nth(1)).toContainText('Not in the pages of the frames on show');

    // Shown on the page: the largest thing and what moved are outlined in every frame, each named in words.
    await expect(speed.outline('Phone 320', 'largest')).toHaveCount(0);
    const show = speed.panel.getByRole('checkbox', { name: 'Show on the page' });
    await show.check();
    await expect(show).toBeChecked();
    for (const frame of ['Phone 320', 'Tablet 768']) {
      await expect(speed.outline(frame, 'largest')).toBeVisible();
      await expect(speed.outline(frame, 'moved')).toHaveCount(1);
      await expect(preview.pageIn(frame).locator('[data-ae-preview] #speed')).toContainText(
        'LCP: the largest thing, drawn after 1.9 s',
      );
      await expect(preview.pageIn(frame).locator('[data-ae-preview] #speed')).toContainText(
        'CLS: moved 110 pixels down',
      );
    }
    // The outline lies on the picture itself.
    const picture = (await preview.pageIn('Phone 320').locator('#hero').boundingBox())!;
    const outline = (await speed.outline('Phone 320', 'largest').boundingBox())!;
    expect(Math.abs(outline.x - picture.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(outline.width - picture.width)).toBeLessThanOrEqual(1);
    // A page that is loaded anew is told again what to outline.
    await preview.reloadButton.click();
    await expect(speed.outline('Phone 320', 'largest')).toBeVisible();
    await show.uncheck();
    await expect(speed.outline('Phone 320', 'largest')).toHaveCount(0);

    // From the largest thing to the line it was written on.
    await largest.getByRole('button', { name: 'Open in code' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 9, column \d+$/)).toBeVisible();
    // Back in the Preview the result is as it was left.
    await app.showView('Preview');
    await expect(speed.headline).toHaveText('How /tea loads on a phone');
    await expect(largest).toContainText(`${APP_FILE}, line 9`);
  });

  test('CWV-05 a measurement says what it is doing, can be stopped, and says why it gave nothing', async ({
    app,
    core,
    project,
  }) => {
    // Each load takes a moment, as a real one does: time to see what is said, and to stop.
    setLoads(core, { task: SLOW, waitMs: 600 });
    const shop = await site();
    const { speed } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await speed.loads.selectOption('9');

    await speed.measure.click();
    await expect(speed.doing).toContainText(
      'Loading the page once without counting it: the first load wakes the browser and the service up.',
    );
    await expect(speed.button).toHaveAttribute('aria-busy', 'true');
    // While it goes there is Stop where Measure was, and the choices cannot be changed under it.
    const stop = speed.panel.getByRole('button', { name: 'Stop' });
    await expect(stop).toBeVisible();
    await expect(speed.measure).toHaveCount(0);
    await expect(speed.profile('Desktop')).toBeDisabled();
    await expect(speed.loads).toBeDisabled();
    await expect(speed.doing).toContainText(/Loading the page, load [2-8] of 9\./);
    await stop.click();
    // What was gathered before the stop is told, and said to be less than was asked for.
    await expect(speed.measured).toContainText(/^[1-8] loads? of the 9 asked for, in the browser\./, {
      timeout: 20_000,
    });
    await expect(speed.measured).toContainText('The measurement was stopped.');
    await expect(speed.doing).toHaveCount(0);
    await expect(speed.measure).toBeEnabled();
    await expect(speed.button).toHaveAttribute('aria-busy', 'false');

    // A service nothing answers at: said in words to act on, and what was measured before stays.
    setLoads(core, { task: [] });
    await speed.measure.click();
    await expect(speed.panel.getByRole('alert')).toHaveText(
      `Nothing answers at ${shop.address}. Start the service, or show another address in the Preview.`,
    );
    await expect(speed.headline).toHaveText('How /tea loads on a phone');
    await expect(speed.measure).toBeEnabled();
    // The next measurement takes the complaint away.
    setLoads(core, { task: SLOW });
    await speed.loads.selectOption('3');
    await speed.measure.click();
    await expect(speed.measured).toContainText('3 loads in the browser.', { timeout: 20_000 });
    await expect(speed.panel.getByRole('alert')).toHaveCount(0);
  });

  test('CWV-06 a measurement goes on without the window, and a window that comes back finds it', async ({
    app,
    core,
    project,
  }) => {
    // Slow enough that the window is back long before the loads are done.
    setLoads(core, { task: SLOW, waitMs: 1500 });
    const shop = await site();
    const { speed } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await speed.loads.selectOption('9');
    await speed.measure.click();
    await expect(speed.doing).toContainText(/Loading the page, load \d of 9\./);

    // The window is loaded anew in the middle: the core goes on measuring, and says where it is.
    await app.page.reload();
    await speed.button.click();
    await expect(speed.panel.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(speed.doing).toBeVisible();
    // No longer slowed: the rest of the loads are made at once, and the result is there when they are done.
    setLoads(core, { task: SLOW });
    await expect(speed.headline).toHaveText('How /tea loads on a phone', { timeout: 30_000 });
    await expect(speed.measured).toContainText('9 loads in the browser.');
    await expect(speed.marks('Phone 320').locator('.speed-mark')).toHaveCount(3);
  });

  test('CWV-07 the numbers go to the agent with the elements and their files, and a task is written from them', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW, base: FAST });
    const shop = await site();
    const base = await site();
    const { preview, speed, taskId } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await core.request('seo.set', { taskId, base: base.address });
    await speed.run('How /tea loads on a phone');
    await expect(speed.section('The largest thing on the first screen')).toContainText(`${APP_FILE}, line 9`);

    await speed.panel.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(speed.panel).toContainText('It goes along with your next message.');
    const title = 'Speed of /tea, Mobile: LCP 1.9 s, CLS 0.07, TBT 450 ms';
    const shown = app.conversation.getByRole('region', { name: `From the preview: ${title}` });
    await expect(shown).toContainText(
      'How /tea loads on a phone, measured in the browser: 5 loads, the middle one told.',
    );
    await expect(shown).toContainText(
      '- LCP: The largest thing on the first screen was drawn after 1.9 s (1.9 s over 5 loads). Against the base 1.6 s: slower by 19%, more than the 10% allowed.',
    );
    await expect(shown).toContainText(
      'The largest thing on the first screen: <img#hero>, the picture /hero.png, 480 by 300 pixels.',
    );
    await expect(shown).toContainText(`Selector: #hero. Where: ${APP_FILE}, line 9.`);
    await expect(shown).toContainText('Selector: #text. Where: no file is known.');
    await expect(shown).toContainText('- /hero.png, 793 KB, new with this task');
    await expect(preview.attached).toContainText(title);

    // A task of its own, on Home, with the numbers in it and what done means. Nothing starts by itself.
    await speed.panel.getByRole('button', { name: 'Write a task from this' }).click();
    const box = app.page.getByRole('textbox', { name: 'New task' });
    await expect(box).toHaveValue('Make /tea load as it did on the base: LCP 1.9 s, CLS 0.07, TBT 450 ms, FCP 1.7 s');
    const goes = app.page.getByRole('region', { name: 'What goes with the task' });
    await expect(goes).toContainText('What was found goes to the agent with the task');
    await goes.getByText('Read it').click();
    await expect(goes.getByLabel('What was found')).toContainText('Everything above was measured, not guessed.');
    await expect(goes.getByLabel('What was found')).toContainText(
      "- LCP of /tea is not worse than the base's by more than 10%, measured the same way (now 1.9 s, the base 1.6 s)",
    );
    await expect(goes.getByLabel('What was found')).toContainText('- the page looks and works as it did');
    // The first line of what done means is one the editor measures for itself.
    await expect(goes.getByLabel('What was found')).toContainText(
      '- vitals "/tea" mobile: LCP not slower than the base by more than 10 %, CLS not worse than the base by more than 10 %, TBT not slower than the base by more than 10 %, FCP not slower than the base by more than 10 %',
    );
  });

  test('CWV-08 without a browser the panel says what to install, and the rest of the Preview works', async ({
    app,
    core,
    project,
  }) => {
    // A computer without Chrome, Chromium or Edge: the browser the core was told of is not there.
    rmSync(path.join(core.toolsDir, 'browser'));
    setLoads(core, { task: SLOW });
    const shop = await site();
    const { preview, speed } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);

    await expect(speed.panel.getByRole('status').filter({ hasText: 'Measuring a page needs' })).toHaveText(
      'Measuring a page needs Chrome, Chromium or Edge on this computer: it is loaded in that browser, without a window. Install one of them and press Measure again.',
    );
    await expect(speed.measure).toBeDisabled();
    await expect(speed.headline).toHaveText('The page was not measured yet');
    // Nothing else is the worse for it: the page is on show, and its SEO was checked.
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Green tea' })).toBeVisible();
    const seo = preview.view.getByRole('group', { name: 'Tools' }).getByRole('button', { name: /^SEO/ });
    await expect(seo.locator('.count')).toHaveText(/^\d+$/);
    expect(core.calls('browser')).toEqual([]);
  });

  test('CWV-19 the number to look at first stands at the top in a sentence, over a tile for each number', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW, base: FAST });
    const shop = await site();
    const base = await site();
    const { speed, taskId } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await core.request('seo.set', { taskId, base: base.address });
    await speed.button.click();
    await speed.button.click();
    await speed.run('How /tea loads on a phone');

    // The head says how the numbers were made and when; Measure is now Measure again.
    await expect(speed.panel.getByText(/^5 loads in the browser, in turns with the base · \d\d:\d\d$/)).toBeVisible();
    await expect(speed.measure).toHaveText('Measure again');
    // The number that most wants looking at, in a sentence: it needs work and the base had none of it.
    const finding = speed.panel.getByRole('heading', { level: 3 }).first();
    await expect(finding).toHaveText('Scripts keep the page from answering for 450 ms');
    await expect(speed.panel.locator('.speed-finding')).toHaveAttribute('data-tone', 'needs');
    await expect(speed.panel.locator('.speed-finding p')).toHaveText(
      'Needs work: Lighthouse calls up to 200 ms good and more than 600 ms poor. TBT 450 ms, the base 0 ms: slower, where the base had none. The longest stretch was 500 ms, at 2.0 s.',
    );
    // Every tile stands against the base, with the allowance.
    await expect(speed.number('LCP')).toContainText('1.9 s');
    await expect(speed.number('LCP').locator('.speed-against')).toHaveText(
      'the base 1.6 s: slower by 19%, more than the 10% allowed',
    );
    await expect(speed.number('TBT')).toHaveAttribute('data-rating', 'needs');

    // A page that moves a lot: the moment it moved, and how many things went how far.
    const moving = [load(1900, { shift: 0.3 }), load(1880, { shift: 0.3 }), load(1930, { shift: 0.3 })];
    setLoads(core, { task: moving, base: FAST });
    await speed.loads.selectOption('3');
    await speed.run('How /tea loads on a phone');
    await expect(finding).toHaveText('At 2.3 s 2 things moved 110 pixels down');
    await expect(speed.panel.locator('.speed-finding')).toHaveAttribute('data-tone', 'bad');
    await expect(speed.number('CLS').getByText('Poor')).toBeVisible();

    // A page as good as the base: said so, and there is nothing to ask the agent to fix.
    setLoads(core, { task: FAST, base: FAST });
    await speed.run('How /tea loads on a phone');
    await expect(finding).toHaveText('Every number is good, and none is worse than the base allows');
    await expect(speed.panel.locator('.speed-finding')).toHaveAttribute('data-tone', 'good');
    await expect(speed.panel.getByRole('button', { name: /^Ask .* to fix$/ })).toHaveCount(0);
    await expect(speed.panel.getByRole('button', { name: 'Show it to the agent' })).toBeVisible();
  });

  test('CWV-20 the middle load lies on a line of time, with what the task asks for new and the base beside it', async ({
    app,
    core,
    project,
  }) => {
    // The task asks for one thing more than the base, among fourteen small scripts both ask for.
    const task = [1900, 1880, 1930].map((lcp) =>
      load(lcp, { shift: 0.07, blocks: 500, asks: '/policy.json', modules: 14 }),
    );
    const theirs = [1600, 1580, 1640].map((lcp) => load(lcp, { png: false, modules: 14 }));
    setLoads(core, { task, base: theirs });
    const shop = await site();
    const base = await site();
    const { speed, taskId } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await core.request('seo.set', { taskId, base: base.address });
    await speed.button.click();
    await speed.button.click();
    await speed.loads.selectOption('3');
    await speed.run('How /tea loads on a phone');

    // The load in the middle by LCP, from 0 to the end of its long task.
    const line = speed.panel.getByRole('region', { name: 'The middle load, 0 to 2.5 s' });
    await expect(line).toContainText('One real load of the 3: the one in the middle by LCP');
    await expect(line.getByRole('list', { name: 'Moments of the middle load' }).getByRole('listitem')).toHaveText([
      'FCP 1.7 s',
      'LCP 1.9 s',
      'Shift 0.07 · 2.3 s',
    ]);
    // Twelve of the seventeen requests: the page, what is new, then the longest, in the order they went.
    const rows = line.getByRole('list', { name: 'Requests of the middle load' }).getByRole('listitem');
    await expect(rows).toHaveCount(12);
    await expect(rows.first()).toContainText('/tea');
    await expect(rows.first()).toContainText('from 0 ms, 600 ms');
    await expect(rows.nth(1)).toContainText('/src/part1.ts');
    await expect(rows.last()).toContainText('/policy.json');
    await expect(rows.last()).toContainText('from 900 ms, 1.4 s · new with this task');
    await expect(rows.filter({ hasText: 'new with this task' })).toHaveCount(1);
    // Each bar lies where its request went on the line: the picture from 700 to 1850 of 2500 ms.
    const picture = rows.filter({ hasText: '/hero.png' });
    const track = (await picture.locator('.speed-line-track').boundingBox())!;
    const bar = (await picture.locator('.speed-line-bar').boundingBox())!;
    expect(Math.abs((bar.x - track.x) / track.width - 700 / 2500)).toBeLessThan(0.01);
    expect(Math.abs(bar.width / track.width - 1150 / 2500)).toBeLessThan(0.01);
    // What held the page up, and the base's own moments, loaded in turns.
    await expect(line).toContainText('Scripts held the page · TBT 450 ms');
    await expect(line.getByRole('img', { name: '1 stretch: 500 ms at 2.0 s' })).toBeVisible();
    await expect(line.getByRole('img', { name: 'The base: LCP at 1.6 s, nothing moved' })).toBeVisible();

    // All of them, and back.
    await expect(line).toContainText(
      '12 of 17 requests: the page itself, those new with this task, those that failed, and the longest.',
    );
    await line.getByRole('button', { name: 'Show all 17' }).click();
    await expect(rows).toHaveCount(17);
    await expect(line).toContainText('All 17 requests.');
    await line.getByRole('button', { name: 'Show fewer' }).click();
    await expect(rows).toHaveCount(12);

    // Without a base nothing is new, and there is no row of the base.
    await core.request('seo.set', { taskId, base: '' });
    await speed.button.click();
    await speed.button.click();
    await speed.run('How /tea loads on a phone');
    await expect(speed.against).toContainText('No base is known to compare with');
    await expect(rows.filter({ hasText: 'new with this task' })).toHaveCount(0);
    await expect(line.getByRole('img', { name: /^The base:/ })).toHaveCount(0);
  });

  test('CWV-21 the agent is asked to fix what is worse than the base allows, with everything that was measured', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW, base: FAST });
    const shop = await site();
    const base = await site();
    const { speed, taskId } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
    await core.request('seo.set', { taskId, base: base.address });
    await speed.run('How /tea loads on a phone');
    await expect(speed.section('The largest thing on the first screen')).toContainText(`${APP_FILE}, line 9`);

    // The task's agent by name, beside the numbers.
    await speed.panel.getByRole('button', { name: 'Ask Practice agent to fix' }).click();
    await expect(app.messages.last()).toContainText(
      "/tea loads worse on a phone than it does on the base: LCP 1.9 s, CLS 0.07, TBT 450 ms, FCP 1.7 s. Find out why and fix it, so that no number is worse than the base's by more than 10%.",
    );
    await expect(app.messages.last()).toContainText(
      'Keep the page looking and working as it does. Everything below was measured, not guessed.',
    );
    await expect(app.messages.last()).toContainText(`Selector: #hero. Where: ${APP_FILE}, line 9.`);
    await expect(app.messages.last()).toContainText('- /hero.png, 793 KB, new with this task');
    await expect(speed.panel.getByRole('status').filter({ hasText: 'Asked.' })).toHaveText(
      'Asked. The answer comes in the conversation.',
    );
    await expect(speed.panel.getByRole('button', { name: 'Asked Practice agent' })).toBeVisible();
  });

  // Both themes are read: the same markup in other colours is another answer to "can this be read?".
  for (const theme of ['dark', 'light'] as const) {
    test(`CWV-09 the panel and the marks pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      core,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      /** What axe finds wrong in the panel and at the heads of the frames, by the rules the other screens are read by. */
      const problems = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .include('section.speed')
          .include('.preview-frame-marks')
          // The pages in the frames are the app's own, and not ours to answer for.
          .exclude('iframe')
          .analyze();
        return found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      // Loads that disagree, a number worse than allowed, one better and one the same: every colour there is.
      const task = [load(1900, { shift: 0.07, blocks: 500 }), load(1880, { shift: 0.3 }), load(5400, { blocks: 900 })];
      setLoads(core, { task, base: FAST });
      const shop = await site();
      const base = await site();
      const { speed, taskId } = await openSpeed(app, (await project()).dir, `${shop.address}/tea`);
      expect.soft(await problems(), 'Before anything is measured').toEqual([]);
      await core.request('seo.set', { taskId, base: base.address });
      await speed.loads.selectOption('3');
      await speed.run('How /tea loads on a phone');
      await speed.panel.locator('details.seo-kept summary').click();
      await expect(speed.marks('Phone 320').locator('.speed-mark')).toHaveCount(3);
      expect.soft(await problems(), 'A measurement against the base, with what is kept open').toEqual([]);
    });
  }
});
