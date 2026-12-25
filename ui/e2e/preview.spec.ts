import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  APP_FILE,
  expect,
  setAvds,
  setEmulatorApp,
  setEmulators,
  setSimulatorApp,
  setSimulators,
  simulatorRuns,
  standInNote,
  test,
  unique,
  writeBuiltApk,
  writeBuiltApp,
  writeIn,
} from './support/fixtures';
import { DARK, LIGHT, openPreview, pageOf, Preview, startPage, type TestApp } from './support/previewPage';
import { startMirrorPage } from './support/mirrorPage';

/**
 * A dev script that really serves the test page and says where, as a dev server does.
 * It takes any free port, so two tests never meet.
 */
const serveScript = (page: string) => `import { createServer } from 'node:http';
const page = ${JSON.stringify(page)};
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(page);
});
server.listen(0, '127.0.0.1', () => console.log('  Local:   http://localhost:' + server.address().port + '/'));
`;

/** A port nothing listens on, held for a moment and let go. */
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test.describe('The Preview of a task', () => {
  let shop: TestApp;
  test.beforeEach(async () => {
    shop = await startPage();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => shop.server.close(resolve));
  });

  test('PV-01 without a running app the view says so, starts the dev script and shows the page it serves', async ({
    app,
    project,
  }) => {
    const site = await project({ devScript: 'node serve.mjs', git: false });
    site.write('serve.mjs', serveScript(pageOf(1)));
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: site.dir });
    await app.showView('Preview');
    const preview = new Preview(app);

    await expect(preview.view.getByRole('heading', { name: 'Nothing is running' })).toBeVisible();
    await expect(preview.view).toContainText(
      'Start the project here, or type the address of an app that runs already.',
    );
    await expect(preview.addressBox).toHaveValue('');
    await expect(preview.tool('Pick an element')).toBeDisabled();

    // The same start the Run tab makes; the address is the one the script prints.
    await preview.view.getByRole('button', { name: 'Start dev' }).click();
    // The script has to start, say where it serves and be asked through a new relay: on a busy machine that takes a while.
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(preview.pageIn('Tablet 768').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(preview.addressBox).toHaveValue(/^localhost:\d+$/);
    await expect(preview.status).toContainText(/localhost:\d+, the dev server of this task/);
    await expect(app.conversation.getByRole('region', { name: 'The preview is live' })).toContainText(
      'The preview is live',
    );

    // The Run tab shows the same script as running, at the same address.
    await app.showView('Code');
    await app.openBottom('Run');
    await expect(app.service('dev').getByRole('link', { name: /^localhost:\d+$/ })).toBeVisible();
    await app.core.request('run.stop', { taskId });
  });

  test('PV-02 the page is shown at each chosen width, scaled to fit, and never scrolls sideways', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);

    // Phone and tablet to begin with; each page is laid out at exactly its width. The bar names the widths on the
    // screen; Add devices has all of them, ticked when on the screen.
    await expect(preview.widthChips).toHaveText(['320', '768']);
    await expect(preview.picker).toHaveCount(0);
    await preview.openWidths();
    await expect(preview.chip(320)).toBeChecked();
    await expect(preview.chip(768)).toBeChecked();
    await expect(preview.chip(1024)).not.toBeChecked();
    // The widths offered without asking: phones, a tablet, laptops and desktops.
    await expect(preview.widths.getByRole('checkbox')).toHaveCount(7);
    await expect(preview.pageIn('Phone 320').locator('#vw')).toHaveText('320');
    await expect(preview.pageIn('Tablet 768').locator('#vw')).toHaveText('768');
    await expect(preview.view.getByText(/^Shown at \d+%$/)).toBeVisible();
    await expect(preview.status).toContainText('Reloads when the code changes.');

    // More widths than fit at that size: the frames get smaller, the view still does not scroll sideways.
    await preview.chip(1024).check();
    await preview.chip(1600).check();
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    await expect(preview.pageIn('Laptop 1024').locator('#vw')).toHaveText('1024');
    await expect(preview.pageIn('Wide 1600').locator('#vw')).toHaveText('1600');
    const stage = preview.view.locator('.preview-stage');
    expect(await stage.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await preview.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const label = (await preview.view.getByText(/^Shown at \d+%$/).textContent()) ?? '';
    const scale = Number(/(\d+)%/.exec(label)?.[1]);
    expect(scale).toBeLessThan(100);
    // What is drawn is the page's width times the scale that is named.
    const drawn = (await preview.pageIn('Wide 1600').locator('body').boundingBox())!.width;
    expect(Math.abs(drawn - (1600 * scale) / 100)).toBeLessThan(1600 * 0.011);

    // A width that is switched off leaves; the others stay as they were, without loading anew.
    const servedBefore = await preview.servedIn('Phone 320');
    await preview.openWidths();
    await preview.chip(1600).uncheck();
    await expect(preview.widthChips).toHaveText(['320', '768', '1024']);
    // Escape closes Add devices.
    await preview.page.keyboard.press('Escape');
    await expect(preview.picker).toHaveCount(0);
    await expect(preview.frame('Wide 1600')).toHaveCount(0);
    await expect(preview.pageIn('Phone 320').locator('#vw')).toHaveText('320');
    expect(await preview.servedIn('Phone 320')).toBe(servedBefore);
  });

  test('PV-03 a width of one’s own is added and removed, and the choices are remembered for the task', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address, '/login');

    const tabletServed = await preview.servedIn('Tablet 768');
    await preview.openWidths();
    const box = preview.picker.getByRole('textbox', { name: 'Your width in pixels' });
    // What is not a width is refused in words.
    await box.fill('wide');
    await box.press('Enter');
    await expect(preview.view.getByRole('alert')).toHaveText('Type a width from 200 to 3840 pixels.');
    await box.fill('414');
    await preview.picker.getByRole('button', { name: 'Add width' }).click();
    await expect(preview.view.getByRole('alert')).toHaveCount(0);
    await expect(box).toHaveValue('');

    // A width of one's own, ticked, with a cross to remove it, and a frame of that width.
    const own = preview.chip(414);
    await expect(own).toBeChecked();
    await expect(preview.picker.getByRole('group', { name: 'Your own widths' })).toContainText('414');
    await expect(preview.pageIn('Phone 414').locator('#vw')).toHaveText('414');
    // The new frame stands between the two that were there; neither of them loaded anew for it.
    expect(await preview.servedIn('Tablet 768')).toBe(tabletServed);
    await expect(preview.widthChips).toHaveText(['320', '414', '768']);
    await preview.themeForAll('Dark').click();
    await expect.poll(() => preview.background('Phone 414')).toBe(DARK);

    // Coming back to the task: the same widths, theme and address, with nothing typed again.
    await app.page.reload();
    await expect(preview.addressBox).toHaveValue(`${shop.address}/login`);
    await preview.openWidths();
    await expect(preview.chip(414)).toBeChecked();
    await expect(preview.themeForAll('Dark')).toHaveAttribute('aria-pressed', 'true');
    await expect(preview.pageIn('Phone 414').locator('#vw')).toHaveText('414');
    await expect.poll(() => preview.background('Phone 414')).toBe(DARK);

    // Its own width can be switched off like any other, and the cross takes it away for good.
    await own.uncheck();
    await expect(preview.frame('Phone 414')).toHaveCount(0);
    await expect(own).not.toBeChecked();
    await preview.picker.getByRole('button', { name: 'Remove your width 414' }).click();
    await expect(preview.chip(414)).toHaveCount(0);
    await app.page.reload();
    await expect(preview.pageIn('Phone 320').locator('#vw')).toHaveText('320');
    await preview.openWidths();
    await expect(preview.chip(414)).toHaveCount(0);
  });

  test('PV-04 the theme for all reaches every page, one frame can differ, and "As all" brings it back', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const phone = preview.frame('Phone 320');
    const tablet = preview.frame('Tablet 768');

    // Light to begin with: in the style sheet, and in what the page's script is told.
    expect(await preview.background('Phone 320')).toBe(LIGHT);
    await expect(preview.pageIn('Phone 320').locator('#js-theme')).toHaveText('light');
    expect(await preview.schemeColor('Phone 320')).toBe('rgb(1, 1, 1)');
    // A frame follows the theme for all: its "⋯" says "As all".
    const looks = async (frame: string) =>
      (await preview.menuOf(frame)).getByRole('group', { name: `How ${frame} looks` });
    await expect((await looks('Tablet 768')).getByRole('button', { name: 'As all' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await preview.page.keyboard.press('Escape');

    await preview.themeForAll('Dark').click();
    for (const frame of ['Phone 320', 'Tablet 768']) {
      await expect.poll(() => preview.background(frame)).toBe(DARK);
      // A script that listens is told; a colour that lets the browser choose turns too.
      await expect(preview.pageIn(frame).locator('#js-theme')).toHaveText('dark');
      await expect.poll(() => preview.schemeColor(frame)).toBe('rgb(254, 254, 254)');
    }
    // Nothing is said under a frame whose theme is simply shown.
    await expect(tablet.locator('.preview-frame-note')).toHaveCount(0);

    // The phone alone in light, from its "⋯"; its line says so.
    await (await looks('Phone 320')).getByRole('button', { name: 'Light' }).click();
    await expect.poll(() => preview.background('Phone 320')).toBe(LIGHT);
    await expect(preview.pageIn('Phone 320').locator('#js-theme')).toHaveText('light');
    expect(await preview.background('Tablet 768')).toBe(DARK);
    await expect((await looks('Phone 320')).getByRole('button', { name: 'Light' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(phone).toContainText('Browser · loaded · Light here');
    await preview.page.keyboard.press('Escape');
    await expect(tablet).not.toContainText('here');

    await (await looks('Phone 320')).getByRole('button', { name: 'As all' }).click();
    await expect.poll(() => preview.background('Phone 320')).toBe(DARK);
    await preview.page.keyboard.press('Escape');
    await expect(phone).not.toContainText('Light here');

    // A page that loads anew is dark from its first script on: many pages ask once, at the start.
    const before = await preview.servedIn('Tablet 768');
    await preview.reloadButton.click();
    await expect.poll(() => preview.servedIn('Tablet 768')).toBeGreaterThan(before);
    await expect(preview.pageIn('Tablet 768').locator('#first-theme')).toHaveText('dark');
    await expect(preview.pageIn('Tablet 768').locator('#js-theme')).toHaveText('dark');
    await expect.poll(() => preview.background('Tablet 768')).toBe(DARK);
  });

  test('PV-06 picking an element outlines and names it, shows it in the conversation and marks it on every width', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    // The tool says what it is for on the rail, and how it is used while it is taken up.
    await expect(preview.tool('Pick an element')).toHaveAttribute(
      'title',
      'Pick an element of the page to talk about it',
    );
    await preview.useTool('Pick an element');
    await expect(preview.view).toContainText('Click anything in the page. The pick is marked on every width.');

    // Under the pointer: an outline and a name with the size.
    const alert = preview.pageIn('Phone 320').locator('p.alert');
    await preview.pointAt(alert);
    await expect(preview.drawn('Phone 320', 'hover-label')).toHaveText(/^p\.alert\s+280 × \d+$/);

    // A click picks it. The page leaves no trace of a file for it, and none is made up.
    await preview.clickOn(alert);
    await expect(preview.picked.getByRole('heading')).toHaveText('<p> “Too many attempts.”');
    await expect(preview.picked).toContainText('picked on phone 320');
    await expect(preview.picked).toContainText('No file is known');
    await expect(preview.picked).toContainText(/Here\s*280 by \d+/);
    await expect(preview.picked.getByRole('button', { name: 'Open in code' })).toHaveCount(0);
    await expect(app.messageBox).toBeFocused();

    // Marked where it was picked, and found again on the other width.
    await expect(preview.drawn('Phone 320', 'mark-label')).toHaveText('p.alert');
    await expect(preview.drawn('Tablet 768', 'mark-label')).toHaveText('the same element here');
    const mark = await preview.drawn('Tablet 768', 'mark').boundingBox();
    const there = await preview.pageIn('Tablet 768').locator('p.alert').boundingBox();
    expect(Math.abs(mark!.x - there!.x)).toBeLessThan(2);
    expect(Math.abs(mark!.width - there!.width)).toBeLessThan(2);

    // "Pick its parent" goes one element out, in the frame it was picked in.
    await preview.picked.getByRole('button', { name: 'Pick its parent' }).click();
    await expect(preview.picked.getByRole('heading')).toContainText('<body>');
    await expect(preview.picked).toContainText('picked on phone 320');

    // Escape puts the tool down; the pick stays until it is sent or left out.
    await app.page.keyboard.press('Escape');
    await expect(preview.tool('Pick an element')).toHaveAttribute('aria-pressed', 'false');
    await expect(preview.picked).toBeVisible();
    await preview.attached.getByRole('button', { name: 'Leave it out' }).click();
    await expect(preview.picked).toHaveCount(0);
    await expect(preview.drawn('Tablet 768', 'mark-label')).toBeHidden();
  });

  test('PV-07 an element that a build plugin marked with its file and line opens there in the editor', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.useTool('Pick an element');
    // A disabled button takes no clicks of its own; it is picked all the same.
    await preview.clickOn(preview.pageIn('Tablet 768').locator('#submit'));

    await expect(preview.picked.getByRole('heading')).toHaveText('<button> “Try again in 42 s”');
    await expect(preview.picked).toContainText('picked on tablet 768');
    await expect(preview.picked).toContainText(/Here\s*\d+ by 46, disabled/);
    await expect(preview.drawn('Tablet 768', 'mark-label')).toHaveText('button#submit · app.ts:9');
    const source = preview.picked.getByRole('button', { name: `${APP_FILE}, line 9` });
    await expect(source).toBeVisible();

    await source.click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 9, column \d+$/)).toBeVisible();

    // The pick is still there on the way back, and "Open in code" goes to the same place.
    await app.showView('Preview');
    await expect(preview.drawn('Tablet 768', 'mark-label')).toHaveText('button#submit · app.ts:9');
    await preview.picked.getByRole('button', { name: 'Open in code' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.page.getByText(/^Line 9, column \d+$/)).toBeVisible();
  });

  test('PV-08 the notes React, Vue and Svelte leave on an element are read; a file nearby is told as nearby', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address, '/?root=');
    await preview.useTool('Pick an element');
    const page = preview.pageIn('Tablet 768');

    // React: where the element was written, and the components around it, outermost first.
    await preview.clickOn(page.locator('#react-el'));
    await expect(preview.picked.getByRole('heading')).toHaveText('SubmitButton “Written with React”');
    await expect(preview.picked).toContainText(/Component\s*LoginPage › LoginForm › SubmitButton/);
    await expect(preview.picked.getByRole('button', { name: `${APP_FILE}, line 14` })).toBeVisible();
    await expect(preview.drawn('Tablet 768', 'mark-label')).toHaveText('SubmitButton · app.ts:14');

    // Vue: the component and its file, and no line, because Vue keeps none.
    await preview.clickOn(page.locator('#vue-el'));
    await expect(preview.picked).toContainText(/Component\s*ShopApp › LimitNote/);
    await expect(preview.picked.getByRole('button', { name: 'src/limits/config.ts', exact: true })).toBeVisible();
    await expect(preview.picked).not.toContainText(', line');

    // Svelte 4 counts lines from 0; the editor counts from 1.
    await preview.clickOn(page.locator('#svelte-el'));
    await expect(preview.picked.getByRole('button', { name: `${APP_FILE}, line 23` })).toBeVisible();

    // An element without a mark of its own inside a marked one: the file is given as the one around it.
    await preview.clickOn(page.locator('#inside'));
    await expect(preview.picked.getByRole('heading')).toHaveText('<em> “Inside a marked element”');
    await expect(preview.picked).toContainText(/Source\s*around it:\s*src\/limits\/config\.ts, line 1/);
    await expect(preview.drawn('Tablet 768', 'mark-label')).toHaveText('em#inside');
  });

  test('PV-09 the picked element goes to the agent with the next message, in words it can use', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.useTool('Pick an element');
    await preview.clickOn(preview.pageIn('Phone 320').locator('#submit'));

    // What goes along is named above the message box.
    await expect(preview.attached).toContainText('<button>');
    await expect(preview.attached).toContainText('phone 320');

    await app.say('What is this for?');
    const told = app.thoughts.last();
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(told).toContainText('About an element picked in the preview at 320 wide (phone):');
    await expect(told).toContainText('- it is a <button> that reads "Try again in 42 s", ');
    await expect(told).toContainText('46, disabled');
    await expect(told).toContainText('- selector: `#submit`');
    await expect(told).toContainText(`- source: \`${APP_FILE}\`, line 9`);
    await expect(told).toContainText('What is this for?');
    await expect(app.messages.last()).toContainText('- selector: `#submit`');

    // Sent once: the next message is about nothing in particular again.
    await expect(preview.attached).toHaveCount(0);
    await expect(preview.picked).toHaveCount(0);
    await expect(preview.drawn('Phone 320', 'mark-label')).toBeHidden();
    await app.say('And what else is here?');
    await expect(app.thoughts.last()).not.toContainText('About an element picked');
  });

  test('PV-10 a drawing on the page is kept with a note and sent to the agent as words', async ({ app, project }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.useTool('Draw on the page');
    await expect(preview.view).toContainText('Draw on the page of one width.');

    // A loop around the message on the phone.
    await preview.circle(preview.pageIn('Phone 320').locator('p.alert'));
    await expect(preview.drawing(1)).toContainText('Your drawing on phone 320, around <p> “Too many attempts.”');
    await expect(preview.drawn('Phone 320', 'strokes').locator('path')).toHaveCount(1);
    await expect(preview.drawn('Phone 320', 'badges')).toHaveText('1');
    await expect(preview.drawn('Tablet 768', 'strokes').locator('path')).toHaveCount(0);

    // A second one on the tablet; the first can be taken back.
    await preview.circle(preview.pageIn('Tablet 768').getByRole('heading', { name: 'Sign in' }));
    await expect(preview.drawing(2)).toContainText('Your drawing on tablet 768, around <h1> “Sign in”');
    await preview.drawing(1).getByRole('button', { name: 'Remove drawing 1' }).click();
    await expect(preview.drawing(1)).toHaveCount(0);
    await expect(preview.drawn('Phone 320', 'strokes').locator('path')).toHaveCount(0);

    // A drawing belongs to the interface, so it is still on the page after the page loads anew.
    const before = await preview.servedIn('Tablet 768');
    await preview.reloadButton.click();
    await expect.poll(() => preview.servedIn('Tablet 768')).toBeGreaterThan(before);
    await expect(preview.drawn('Tablet 768', 'strokes').locator('path')).toHaveCount(1);
    await expect(preview.drawn('Tablet 768', 'badges')).toHaveText('2');

    await preview.drawing(2).getByRole('textbox').fill('Too close to the top');
    await expect(preview.attached).toContainText('drawing 2');
    await expect(preview.attached).toContainText('tablet 768');
    await app.say('What do you see there?');
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(app.thoughts.last()).toContainText(
      'The user marked the area around the <h1> that reads "Sign in" at 768 wide (drawing 2). Their note: "Too close to the top".',
    );
    await expect(app.thoughts.last()).toContainText('- selector: `body > h1`');
    await expect(app.thoughts.last()).toContainText('- source: no file is known');
    await expect(preview.drawing(2)).toHaveCount(0);
    await expect(preview.drawn('Tablet 768', 'strokes').locator('path')).toHaveCount(0);
  });

  test('PV-11 the frames load anew when a file of the task changes, and with the Reload button', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const taskId = app.taskId();
    const first = await preview.servedIn('Phone 320');

    // A file saved by hand.
    await app.core.request('files.write', { taskId, path: 'README.md', text: '# Shop\n\nChanged by hand.\n' });
    await expect.poll(() => preview.servedIn('Phone 320')).toBeGreaterThan(first);
    await expect.poll(() => preview.servedIn('Tablet 768')).toBeGreaterThan(first);
    await expect(preview.status).toContainText(/Reloaded at \d\d:\d\d after a change\./);

    // A file the agent changes.
    const second = await preview.servedIn('Phone 320');
    await app.letAgentEdit('Change the limit');
    await expect.poll(() => preview.servedIn('Phone 320')).toBeGreaterThan(second);

    // A new file.
    const third = await preview.servedIn('Phone 320');
    await app.core.request('files.create', { taskId, path: 'src/extra.ts', folder: false });
    await expect.poll(() => preview.servedIn('Phone 320')).toBeGreaterThan(third);

    const fourth = await preview.servedIn('Phone 320');
    await preview.reloadButton.click();
    await expect.poll(() => preview.servedIn('Phone 320')).toBeGreaterThan(fourth);
  });

  test('PV-12 a page that reloads itself is left to do so', async ({ app, project }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address, '/?hot=1');
    await expect(preview.status).toContainText('The page reloads itself when the code changes.');
    await expect(app.conversation.getByRole('region', { name: 'The preview is live' })).toContainText(
      'The page reloads itself when you or Practice agent change the code.',
    );

    // What stands in the frames, not what the app was asked for: the core reads the page too, for the SEO panel.
    const shown = async () => [await preview.servedIn('Phone 320'), await preview.servedIn('Tablet 768')];
    const before = await shown();
    await app.core.request('files.write', { taskId: app.taskId(), path: 'README.md', text: '# Shop\n\nChanged.\n' });
    // Long enough for a reload to have happened, had one been asked for.
    await app.page.waitForTimeout(1500);
    expect(await shown()).toEqual(before);
    // The button still loads the page anew when the user says so.
    await preview.reloadButton.click();
    await expect.poll(() => preview.servedIn('Phone 320')).toBeGreaterThan(Math.max(...before));
    await expect.poll(() => preview.servedIn('Tablet 768')).toBeGreaterThan(Math.max(...before));
  });

  test('PV-13 an address that is not on this computer is refused in plain words; a project without a dev script says so', async ({
    app,
    project,
  }) => {
    const bare = await project({ git: false });
    bare.write('package.json', '{ "name": "shop", "scripts": { "build": "true" } }\n');
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: bare.dir });
    await app.showView('Preview');
    const preview = new Preview(app);
    await expect(preview.view).toContainText(
      'This project has no dev script in package.json. Start the app in the terminal, then type its address above.',
    );
    await expect(preview.view.getByRole('button', { name: /^Start/ })).toHaveCount(0);

    await preview.show('example.com/login');
    await expect(preview.view.getByRole('alert')).toHaveText(
      'Only an app on this computer can be shown: localhost, 127.0.0.1 or [::1]. "example.com" is somewhere else.',
    );
    await expect(preview.view.locator('iframe')).toHaveCount(0);
    await preview.show('https://localhost:3000');
    await expect(preview.view.getByRole('alert')).toHaveText(
      'Only http addresses can be shown. https is not supported yet.',
    );

    // A good address after a refused one shows the page, and the refusal is gone.
    await preview.show(`http://${shop.address}`);
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(preview.view.getByRole('alert')).toHaveCount(0);
    await expect(preview.addressBox).toHaveValue(shop.address);

    // An empty address goes back to "nothing is running".
    await preview.show('');
    await expect(preview.view.locator('iframe')).toHaveCount(0);
    await expect(preview.view.getByRole('heading', { name: 'Nothing is running' })).toBeVisible();
  });

  test('PV-14 a page our script is not in, and an address nothing answers at, are told as they are', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);

    // Not an HTML page: it is shown, and the frame says our tools do not work in it.
    await preview.show(`${shop.address}/notes.txt`);
    await expect(preview.pageIn('Phone 320').getByText('Plain notes, not a page.')).toBeVisible();
    await expect(preview.frame('Phone 320')).toContainText(
      'This page did not load our script, so themes, picking and drawing do not work in it.',
    );

    // Back on a page, the note is gone.
    await preview.show(shop.address);
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(preview.frame('Phone 320')).not.toContainText('did not load our script');

    // Nothing listens there: the frame shows a page of ours that says so.
    const nobody = `localhost:${await unusedPort()}`;
    await preview.show(nobody);
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'The app is not running' })).toBeVisible();
    await expect(preview.pageIn('Phone 320').getByText(`Nothing answers at ${nobody}.`)).toBeVisible();
  });

  test('PV-43 what the page asks its service for is listed on one line of time, and kept as a set to send again', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address, '/?asks=1');
    await preview.view
      .getByRole('group', { name: 'Tools' })
      .getByRole('button', { name: /^Requests/ })
      .click();
    const asked = preview.view.getByRole('region', { name: 'What the page asked for' });

    // Noted from the moment the page loaded: three requests, on their way together.
    await expect(asked.getByRole('heading')).toHaveText('Requests');
    await expect(asked.getByText(/^3 in \d+ ms, up to [23] at once$/)).toBeVisible();
    const rows = asked.getByRole('list', { name: 'The requests, in the order they were sent' }).getByRole('listitem');
    await expect(rows).toHaveText([
      /GET\s*\/api\/orders\?page=1\s*\d+ ms\s*200/,
      /GET\s*\/api\/buyers\s*\d+ ms\s*200/,
      /POST\s*\/api\/orders\s*\d+ ms\s*201/,
    ]);

    // Loaded anew, the page is noted from its start again.
    const before = await preview.servedIn('Phone 320');
    await asked.getByRole('button', { name: 'Load the page anew' }).click();
    await expect.poll(() => preview.servedIn('Phone 320')).toBeGreaterThan(before);
    await expect(rows).toHaveCount(3);

    // Kept as a set of the service the page really asked: the app itself, not the relay it is shown through.
    const keep = asked.getByRole('form', { name: 'Keep the requests as a set' });
    await expect(keep.getByLabel('Name of the set')).toHaveValue('The screen /');
    await keep.getByLabel('Name of the set').fill('Sign in screen');
    await keep.getByRole('button', { name: 'Keep as a set' }).click();
    await expect(asked.getByRole('status')).toHaveText(
      `Kept as “Sign in screen”: 3 requests to ${shop.address}, 1 of them changes data and is sent only when ticked. Send it from API, under Sets.`,
    );

    // The set is there in the API view, with what each request was sent with, and is sent the way the page sent it.
    await preview.view
      .getByRole('group', { name: 'What to preview on' })
      .getByRole('button', { name: 'API', exact: true })
      .click();
    await preview.view.getByLabel('Address of the service').fill(shop.address);
    await preview.view.getByLabel('Address of the service').press('Enter');
    await preview.view.getByRole('button', { name: /^Sets/ }).click();
    const sets = preview.view.getByRole('region', { name: 'Sets of requests' });
    await expect(sets.getByRole('list', { name: 'Requests of the set' }).getByRole('listitem')).toHaveText([
      /GET\s*\/api\/orders\?page=1/,
      /GET\s*\/api\/buyers/,
      /POST\s*\/api\/orders\s*changes data/,
    ]);
    await sets.getByLabel('Rounds').selectOption({ label: '3 rounds' });
    await sets.getByRole('button', { name: 'Send to the task alone' }).click();
    const went = sets.getByRole('region', { name: 'How the set went' });
    await expect(went.getByRole('table').locator('tbody tr')).toHaveCount(2);
    await expect(went).toContainText(/The screen as a whole, up to [23] requests at once: [\d.]+ ms/);
    await expect(went).toContainText('One after another they take');
  });

  test('PV-49 the tools of the page stand down the left with what each knows in a number, and open their panel under the frames, one at a time', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address, '/?asks=1&fails=1');
    const tools = preview.view.getByRole('group', { name: 'Tools' });
    await expect(tools.getByRole('button')).toHaveText(['Pick', 'Draw', /^Requests/, /^SEO/, /^Speed/, 'Screenshot']);
    // The rail stands left of the frames, from the top of the stage down.
    const rail = (await tools.boundingBox())!;
    const stage = (await preview.view.locator('.preview-stage').boundingBox())!;
    expect(rail.x + rail.width).toBeLessThanOrEqual(stage.x + 1);
    expect(rail.height).toBeGreaterThan(stage.height);

    // The page noted what it asked for from the moment it loaded: the button counts it before the list opens.
    const requests = preview.tool('Requests');
    await expect(requests).toHaveAccessibleName('Requests, 2 failed of 5');
    await expect(requests.locator('.tool-count')).toHaveText('2');
    await expect(requests).toHaveAttribute('aria-pressed', 'false');

    // Each panel opens under the frames, and another takes its place.
    await requests.click();
    const asked = preview.view.getByRole('region', { name: 'What the page asked for' });
    await expect(asked).toBeVisible();
    await expect(requests).toHaveAttribute('aria-pressed', 'true');
    const under = (await asked.boundingBox())!;
    const frames = (await preview.view.locator('.preview-stage').boundingBox())!;
    expect(under.y).toBeGreaterThanOrEqual(frames.y + frames.height - 1);
    const seo = preview.tool('SEO');
    await seo.click();
    await expect(preview.view.getByRole('region', { name: 'SEO of the page' })).toBeVisible();
    await expect(asked).toHaveCount(0);
    await expect(requests).toHaveAttribute('aria-pressed', 'false');
    await expect(seo).toHaveAttribute('aria-pressed', 'true');
    await expect(seo).toHaveAccessibleName(/^SEO, \d+ to fix$/);
    const speed = preview.tool('Speed');
    await speed.click();
    const measured = preview.view.getByRole('region', { name: 'Speed of the page' });
    await expect(measured).toBeVisible();
    await expect(preview.view.getByRole('region', { name: 'SEO of the page' })).toHaveCount(0);

    // Each closes with its cross, as with its button.
    await preview.view.getByRole('button', { name: 'Close Speed' }).click();
    await expect(measured).toHaveCount(0);
    await expect(speed).toHaveAttribute('aria-pressed', 'false');
    await requests.click();
    await preview.view.getByRole('button', { name: 'Close requests' }).click();
    await expect(asked).toHaveCount(0);
    await expect(requests).toHaveAttribute('aria-pressed', 'false');

    // What is open stays open when the task is looked at again.
    await seo.click();
    await app.showView('Code');
    await app.showView('Preview');
    await expect(preview.view.getByRole('region', { name: 'SEO of the page' })).toBeVisible({ timeout: 20_000 });
    await expect(preview.tool('SEO')).toHaveAttribute('aria-pressed', 'true');
  });

  test('PV-51 an address typed while the app before it is slow shows the new app, and asks the old one for nothing of it', async ({
    app,
    project,
  }) => {
    const old = await startPage({ slowMs: 1500 });
    const settings = await startMirrorPage();
    const showsNew = async (preview: Preview) => {
      for (const frame of ['Phone 320', 'Tablet 768'])
        await expect(preview.pageIn(frame).getByRole('heading', { name: 'Security settings' })).toBeVisible();
    };
    try {
      const preview = await openPreview(app, (await project()).dir, old.address);
      await preview.show(`${settings.address}/settings/security`);
      await showsNew(preview);
      expect(old.asked).not.toContain('/settings/security');

      // The old app again, at a page it is slow with, and the same page of the new one before it answers.
      await preview.show(`${old.address}/settings/security`);
      await expect.poll(() => old.asked).toContain('/settings/security');
      await preview.show(`${settings.address}/settings/security`);
      await showsNew(preview);
      // By now the old app has answered: what it said must not come into a frame.
      await app.page.waitForTimeout(2000);
      await showsNew(preview);
    } finally {
      await new Promise((resolve) => old.server.close(resolve));
      await new Promise((resolve) => settings.server.close(resolve));
    }
  });

  test('PV-50 a request that failed says what came back, is copied as curl, and goes to the agent to be fixed', async ({
    app,
    project,
  }) => {
    // The page's own clipboard, so nothing here touches the clipboard of the machine.
    await app.page.addInitScript(() => {
      let held = '';
      const own = {
        writeText: (next: string) => {
          held = next;
          return Promise.resolve();
        },
        readText: () => Promise.resolve(held),
      };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => own });
      (window as unknown as { copied: () => string }).copied = () => held;
    });
    const preview = await openPreview(app, (await project()).dir, shop.address, '/?asks=1&fails=1');
    await preview.tool('Requests').click();
    const asked = preview.view.getByRole('region', { name: 'What the page asked for' });
    await expect(asked.getByText(/^5 in \d+ ms, up to \d at once$/)).toBeVisible();

    // All of them, or only those that failed: each failed one says what it was answered.
    const which = asked.getByRole('group', { name: 'Which requests are listed' });
    await expect(which.getByRole('button')).toHaveText([/^All\s*5$/, /^Failed\s*2$/]);
    await which.getByRole('button', { name: /^Failed/ }).click();
    const rows = asked.getByRole('list', { name: 'The requests, in the order they were sent' }).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    const put = rows.filter({ hasText: '/api/limits' });
    const missing = rows.filter({ hasText: '/api/missing' });
    await expect(put).toContainText(/PUT\s*\/api\/limits\s*\d+(\.\d)? ms\s*422/);
    await expect(put.getByLabel('What PUT /api/limits was answered')).toHaveText(
      '{"errors":{"perMinute":["is not a number"]}}',
    );
    // An answer read with XMLHttpRequest is kept the same way.
    await expect(missing.getByLabel('What GET /api/missing was answered')).toHaveText('Nothing is at /api/missing');

    // As curl, to where the app really runs, with what the page sent.
    await put.getByRole('button', { name: 'Copy as curl' }).click();
    await expect(put.getByRole('button', { name: 'Copied as curl' })).toBeVisible();
    expect(await app.page.evaluate(() => (window as unknown as { copied: () => string }).copied())).toBe(
      [
        `curl -X PUT 'http://${shop.address}/api/limits' \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  --data-raw '{"perMinute":"five"}'`,
      ].join('\n'),
    );

    // To the agent: what was sent, what came back, and to fix it.
    await put.getByRole('button', { name: 'Ask Practice agent to fix' }).click();
    await expect(app.messages.last()).toContainText(`sent PUT http://${shop.address}/api/limits and was answered 422.`);
    await expect(app.messages.last()).toContainText('{"perMinute":"five"}');
    await expect(app.messages.last()).toContainText('{"errors":{"perMinute":["is not a number"]}}');
    await expect(app.messages.last()).toContainText('Find out why it failed and fix it, then say what you changed.');

    // All of them again: those that went well have nothing under them.
    await which.getByRole('button', { name: /^All/ }).click();
    await expect(rows).toHaveCount(5);
    await expect(rows.filter({ hasText: '/api/buyers' }).getByRole('button')).toHaveCount(0);
  });
});

test.describe('The Preview on a system set to dark', () => {
  test.use({ colorScheme: 'dark' });

  test('PV-05 Light is shown on a dark system, and Dark is the page’s own dark', async ({ app, project }) => {
    const shop = await startPage();
    try {
      const preview = await openPreview(app, (await project()).dir, shop.address);
      // The theme for all starts as Light, whatever the system says.
      for (const frame of ['Phone 320', 'Tablet 768']) {
        await expect.poll(() => preview.background(frame)).toBe(LIGHT);
        // Light from the page's first script on, not dark first and light a moment later.
        await expect(preview.pageIn(frame).locator('#first-theme')).toHaveText('light');
        await expect(preview.pageIn(frame).locator('#js-theme')).toHaveText('light');
        await expect.poll(() => preview.schemeColor(frame)).toBe('rgb(1, 1, 1)');
      }
      await (
        await preview.menuOf('Tablet 768')
      )
        .getByRole('group', { name: 'How Tablet 768 looks' })
        .getByRole('button', { name: 'Dark' })
        .click();
      await expect.poll(() => preview.background('Tablet 768')).toBe(DARK);
      await expect(preview.pageIn('Tablet 768').locator('#js-theme')).toHaveText('dark');
      await expect.poll(() => preview.schemeColor('Tablet 768')).toBe('rgb(254, 254, 254)');
      expect(await preview.background('Phone 320')).toBe(LIGHT);
    } finally {
      await new Promise((resolve) => shop.server.close(resolve));
    }
  });
});

/** What a screenshot is said to be, wherever one is offered. */
const FRESH = 'It is the page loaded anew: not signed in, and without what you typed into the frames.';

test.describe('Screenshots of the page', () => {
  // The browser is a stand-in that writes down each of its runs: with a core of its own, a test sees only its own.
  test.use({ freshCore: true });
  let shop: TestApp;
  test.beforeEach(async () => {
    shop = await startPage();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => shop.server.close(resolve));
  });

  test('PV-19 the Screenshot tool puts a picture of each width into the message, where each can be left out', async ({
    app,
    core,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address, '/login');
    // What a screenshot is, and what it is not, is said before one is taken.
    await expect(preview.shotLine).toHaveText(`A screenshot of phone 320 and tablet 768. ${FRESH}`);
    await preview.themeForAll('Dark').click();
    const looks = (await preview.menuOf('Tablet 768')).getByRole('group', { name: 'How Tablet 768 looks' });
    await looks.getByRole('button', { name: 'Light' }).click();
    await preview.page.keyboard.press('Escape');

    await preview.tool('Screenshot').click();
    const waiting = preview.waitingPictures.getByRole('listitem');
    await expect(waiting).toHaveCount(2);
    await expect(waiting.nth(0)).toContainText('screenshot, phone 320.png');
    await expect(waiting.nth(1)).toContainText('screenshot, tablet 768.png');
    await expect(preview.shotLine).toHaveText(
      '2 screenshots are in your message: phone 320 and tablet 768, loaded anew in the browser.',
    );
    await expect(preview.tool('Screenshot')).toBeEnabled();

    // The browser ran once for each width: without a window, as wide as the frame and higher than it,
    // in the theme of that frame, and sent to a page of the task's own preview.
    const runs = core.calls('browser');
    expect(runs.filter((run) => run.startsWith('--headless=new'))).toHaveLength(2);
    const phone = runs.find((run) => run.includes('--window-size=320,'))!;
    const tablet = runs.find((run) => run.includes('--window-size=768,'))!;
    expect(phone).toContain('--hide-scrollbars');
    expect(phone).toContain('--blink-settings=preferredColorScheme=0');
    expect(tablet).toContain('--blink-settings=preferredColorScheme=1');
    expect(phone).toMatch(/--screenshot=\S+/);
    expect(phone).toMatch(/ http:\/\/127\.0\.0\.1:\d+\/__ae_preview\/shot\/[0-9a-f]{32}$/);
    const frameHeight = (await preview
      .pageIn('Phone 320')
      .locator('body')
      .evaluate(() => window.innerHeight)) as number;
    expect(Number(/--window-size=320,(\d+)/.exec(phone)![1])).toBe(frameHeight + 240);
    // What the core is set up with stays with the core, and nothing of a run is kept.
    expect(runs.join('\n')).not.toContain('the settings of the core were passed on');
    const kept = path.join(core.dataDir, 'tmp', 'shots');
    expect(existsSync(kept) ? readdirSync(kept) : []).toEqual([]);

    // One is left out; the other goes to the agent with the message and is shown in the conversation.
    await preview.waitingPictures.getByRole('button', { name: 'Leave screenshot, tablet 768.png out' }).click();
    await expect(waiting).toHaveCount(1);
    await app.messageBox.fill('What is wrong here?');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(/^I see one picture: image\/png, \d+ bytes\. Nothing was changed\.$/);
    const sent = app.conversation.getByRole('list', { name: 'Pictures sent with this message' });
    await expect(sent.getByRole('img', { name: 'screenshot, phone 320.png' })).toBeVisible();
    await expect(waiting).toHaveCount(0);
    // No screenshot was taken for the sending itself: "Send a screenshot too" is off unless asked for.
    expect(core.calls('browser').filter((run) => run.startsWith('--headless=new'))).toHaveLength(2);

    // A page that has not finished loading when the browser gives up waiting: the picture is taken, and that is said.
    await app.turnEnds();
    writeFileSync(path.join(core.toolsDir, 'state', 'browser', 'never-loads'), '');
    await preview.tool('Screenshot').click();
    await expect(waiting).toHaveCount(2);
    await expect(preview.shotLine).toHaveText(
      '2 screenshots are in your message: phone 320 and tablet 768, loaded anew in the browser. ' +
        'The page was still loading on phone 320 and tablet 768 when its picture was taken.',
    );
  });

  test('PV-20 "Send a screenshot too" takes the pictures at the moment of sending, while the Preview shows the page', async ({
    app,
    core,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const runs = () => core.calls('browser').filter((run) => run.startsWith('--headless=new')).length;
    const goesAlong = app.conversation.getByRole('status', { name: 'About the screenshot that goes along' });
    const sent = app.conversation.getByRole('list', { name: 'Pictures sent with this message' });

    // Off to begin with: a message goes as it is.
    await expect(preview.shotToo).toHaveAttribute('aria-pressed', 'false');
    await expect(goesAlong).toHaveCount(0);
    await app.say('What does this page do?');
    expect(runs()).toBe(0);

    // On: said in words what goes along, and taken when Send is pressed, not before.
    await preview.shotToo.click();
    await expect(preview.shotToo).toHaveAttribute('aria-pressed', 'true');
    await expect(goesAlong).toHaveText(`Goes with your message: A screenshot of phone 320 and tablet 768. ${FRESH}`);
    expect(runs()).toBe(0);
    await app.messageBox.fill('And how does it look?');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(/^I see 2 pictures: image\/png, \d+ bytes, image\/png, \d+ bytes\./);
    expect(runs()).toBe(2);
    await expect(sent.last().getByRole('img', { name: 'screenshot, phone 320.png' })).toBeVisible();
    await expect(sent.last().getByRole('img', { name: 'screenshot, tablet 768.png' })).toBeVisible();
    await expect(app.messageBox).toHaveValue('');
    await app.turnEnds();

    // A browser that fails: the message is not sent, and the words stay in the box.
    writeFileSync(path.join(core.toolsDir, 'state', 'browser', 'fails'), '');
    const before = await app.messages.count();
    await app.messageBox.fill('And now?');
    await app.sendButton.click();
    await expect(app.conversation.getByRole('alert')).toHaveText(
      /^the browser made no picture of the page \d+ pixels wide\. It said: The browser stand-in was told to fail Your message was not sent\.$/,
    );
    await expect(app.messageBox).toHaveValue('And now?');
    expect(await app.messages.count()).toBe(before);
    rmSync(path.join(core.toolsDir, 'state', 'browser', 'fails'));

    // Away from the Preview there is no page on show: the control is gone and no picture is taken.
    const taken = runs();
    await app.showView('Code');
    await expect(preview.shotToo).toHaveCount(0);
    await expect(goesAlong).toHaveCount(0);
    await app.sendButton.click();
    await expect(app.messages.last()).toHaveText('And now?');
    await app.turnEnds();
    expect(runs()).toBe(taken);

    // Back on the Preview it is still on for this task.
    await app.showView('Preview');
    await expect(preview.shotToo).toHaveAttribute('aria-pressed', 'true');
  });

  test('PV-21 with more frames than a message takes pictures, the screenshot is of the first five and says so', async ({
    app,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.openWidths();
    for (const width of [1024, 1200, 1600]) await preview.chip(width).click();
    await preview.picker.getByRole('textbox', { name: 'Your width in pixels' }).fill('414');
    await preview.picker.getByRole('textbox', { name: 'Your width in pixels' }).press('Enter');
    await expect(preview.pageIn('Wide 1600').getByRole('heading', { name: 'Sign in' })).toBeVisible();

    const five = 'phone 320, phone 414, tablet 768, laptop 1024 and desktop 1200';
    await expect(preview.shotLine).toHaveText(
      `A screenshot of ${five} only: a message takes 5 pictures at most. ${FRESH}`,
    );
    await preview.tool('Screenshot').click();
    await expect(preview.waitingPictures.getByRole('listitem')).toHaveCount(5);
    await expect(preview.waitingPictures).not.toContainText('wide 1600');
    await expect(preview.shotLine).toHaveText(
      `5 screenshots are in your message: ${five}, loaded anew in the browser. wide 1600 did not fit: a message takes 5 pictures at most.`,
    );

    // A message that is full takes no more: the tool is off until a picture is left out.
    await preview.openWidths();
    await preview.chip(1600).click();
    await expect(preview.tool('Screenshot')).toBeDisabled();
    await expect(preview.shotLine).toHaveText(
      'A message takes 5 pictures at most. Leave one out to make room for a screenshot.',
    );
    await preview.waitingPictures.getByRole('button', { name: 'Leave screenshot, phone 414.png out' }).click();
    await expect(preview.tool('Screenshot')).toBeEnabled();
    await expect(preview.shotLine).toContainText('A screenshot of phone 320 only: a message takes 5 pictures at most.');
  });

  test('PV-22 without Chrome, Chromium or Edge the screenshot is off and says what it needs', async ({
    app,
    core,
    project,
  }) => {
    // This computer has no browser of that family: the program the core was pointed at is not there.
    rmSync(path.join(core.toolsDir, 'browser'));
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const needs = 'A screenshot needs Chrome, Chromium or Edge on this computer.';

    await expect(preview.tool('Screenshot')).toBeDisabled();
    await expect(preview.shotLine).toHaveText(needs);
    await expect(preview.shotToo).toBeDisabled();
    await expect(preview.shotToo).toHaveAttribute('title', needs);
    await expect(preview.shotToo).toHaveAttribute('aria-pressed', 'false');
    // The other tools work as before, and a message goes without a picture.
    await expect(preview.tool('Pick an element')).toBeEnabled();
    await app.say('What does this page do?');
    await expect(preview.waitingPictures).toHaveCount(0);
  });
});

test.describe('Screenshots for an agent that takes no pictures', () => {
  test.use({ freshCore: true });

  test('PV-23 an agent that takes no pictures gets no screenshot, and the tool says so', async ({
    app,
    core,
    project,
  }) => {
    // The practice agent of the older kind takes no pictures.
    core.env.AE_MOCK_MODES = '1';
    await core.restart();
    const shop = await startPage();
    try {
      const preview = await openPreview(app, (await project()).dir, shop.address);
      const why = 'Practice agent does not take pictures';
      // The same rule as for any picture: one that is picked for the message is refused in the same words.
      await app.conversation.getByRole('button', { name: 'Attach', exact: true }).click();
      const dialog = app.page.waitForEvent('filechooser');
      await app.page.getByRole('menuitem', { name: 'A file from your computer…', exact: true }).click();
      await (
        await dialog
      ).setFiles({
        name: 'shot.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
          'base64',
        ),
      });
      await expect(app.conversation.getByRole('alert')).toHaveText(
        `${why}. Say it in words, or hand the task to an agent that does.`,
      );
      await expect(preview.waitingPictures).toHaveCount(0);
      await expect(preview.tool('Screenshot')).toBeDisabled();
      await expect(preview.shotLine).toHaveText(why);
      await expect(preview.shotToo).toBeDisabled();
      await expect(preview.shotToo).toHaveAttribute('title', why);
      expect(core.calls('browser')).toEqual([]);
    } finally {
      await new Promise((resolve) => shop.server.close(resolve));
    }
  });
});

/** Where a picture of a screen is drawn: it keeps its own shape inside its element. */
async function drawnBox(screen: Locator) {
  return screen.evaluate((img: HTMLImageElement) => {
    const box = img.getBoundingClientRect();
    const fit = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    const [width, height] = [img.naturalWidth * fit, img.naturalHeight * fit];
    return {
      x: box.left + (box.width - width) / 2,
      y: box.top + (box.height - height) / 2,
      width,
      height,
      natural: [img.naturalWidth, img.naturalHeight] as [number, number],
      /** The corner of the element, which the picture may not fill. */
      corner: { x: box.left, y: box.top },
    };
  });
}
/** The middle of one pixel of a picture of a screen, on the page: a browser may round the line between two either way. */
function pixel(box: Awaited<ReturnType<typeof drawnBox>>, x: number, y: number) {
  return { x: box.x + ((x + 0.5) / box.natural[0]) * box.width, y: box.y + ((y + 0.5) / box.natural[1]) * box.height };
}
/**
 * A whole pixel of the page near the middle of one pixel of a picture of a screen, and the pixel of the
 * picture that is under it. WebKit and Firefox press only at whole pixels of the page, and a stand-in's
 * small screen may be drawn with several of its pixels to one of the page: the press is made where it falls
 * well inside one of them, and that one is where it lands.
 */
function wholePixel(box: Awaited<ReturnType<typeof drawnBox>>, x: number, y: number) {
  const along = (start: number, size: number, natural: number, wanted: number) => {
    const middle = Math.round(start + ((wanted + 0.5) / natural) * size);
    for (const step of [0, -1, 1, -2, 2, -3, 3]) {
      const exact = ((middle + step - start) / size) * natural;
      const inside = exact - Math.floor(exact);
      if (inside > 0.2 && inside < 0.8) return { page: middle + step, pixel: Math.floor(exact) };
    }
    throw new Error(`No whole pixel of the page falls well inside a pixel of the picture near ${wanted}`);
  };
  const [across, down] = [along(box.x, box.width, box.natural[0], x), along(box.y, box.height, box.natural[1], y)];
  return { x: across.page, y: down.page, pixel: `${across.pixel} ${down.pixel}` };
}

test.describe('The iOS simulator and the Android emulator', () => {
  // `xcrun` and `adb` are stand-ins that write down what they are asked: with a core of its own, a test sees only its own.
  test.use({ freshCore: true });
  let shop: TestApp;
  test.beforeEach(async () => {
    shop = await startPage();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => shop.server.close(resolve));
  });

  const PHONE = 'AAAA-1111';
  const PAD = 'BBBB-2222';

  test('PV-15 Add devices lists the simulators; one that is ticked is started, opens the app and shows its screen beside the pages', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [
      { udid: PHONE, name: 'iPhone 17 Pro' },
      { udid: PAD, name: 'iPad Air', running: true },
    ]);
    const preview = await openPreview(app, (await project()).dir, shop.address, '/login?next=1&tab=2');
    const asked = (start: string) => core.calls('xcrun').filter((call) => call.startsWith(start)).length;

    // What runs already comes first, under the system it runs. Looking starts nothing.
    await preview.openPicker();
    const rows = preview.devices('iOS 27.0').getByRole('listitem');
    await expect(rows).toHaveText([/^iPad Air\s*running$/, /^iPhone 17 Pro\s*off$/]);
    await expect(preview.picker).toContainText(
      'One that is off starts when you tick it, and shuts down again when you leave Preview. One that ran already is left alone.',
    );
    expect(core.calls('xcrun')).toEqual(['simctl list devices available -j']);

    // The one that is off is started, and the app is opened in it, page and all, through a relay of its own
    // (DV-09: so the page there carries the Mirror's script). The pages stay.
    await preview.pick('iPhone 17 Pro').check();
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    const device = preview.device('iPhone 17 Pro', 'simulator');
    const screen = device.getByRole('img', { name: 'The screen of iPhone 17 Pro' });
    await expect(screen).toBeVisible();
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(true);
    const opened = standInNote(core.toolsDir, 'xcrun', `${PHONE}.url`);
    expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/login\?next=1&tab=2$/);
    expect(opened).not.toContain(shop.address);
    const relay = new URL(opened).origin;
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(device).toContainText('iOS 27.0 · running');
    await expect(preview.bar.getByRole('button', { name: 'Show iPhone 17 Pro' })).toBeVisible();
    const menu = await preview.menuOf('iPhone 17 Pro');
    await expect(menu).toContainText(
      'Started here: it shuts down when you leave Preview. Press on its picture to tap, drag to swipe.',
    );

    // What is shown is the picture the simulator gave of its screen, and it is taken again.
    await expect
      .poll(() => screen.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
      .toEqual([60, 130]);
    const first = await screen.getAttribute('src');
    await expect.poll(() => screen.getAttribute('src')).not.toBe(first);
    await expect(menu).toContainText(`${shop.address}/login?next=1&tab=2 on iPhone 17 Pro`);
    await expect(menu).toContainText(/Picture taken at \d\d:\d\d:\d\d\./);
    expect(asked(`simctl io ${PHONE} screenshot --type=png /`)).toBeGreaterThanOrEqual(2);

    // PV-30: a press on the picture is a tap on the simulator, where it was made. This Mac has idb, which
    // counts in points: the picture has three pixels to one.
    await preview.page.keyboard.press('Escape');
    const tap = pixel(await drawnBox(screen), 30, 65);
    await app.page.mouse.click(tap.x, tap.y);
    await expect.poll(() => core.calls('idb')).toContain(`ui tap --udid ${PHONE} 10 22`);
    const keys = (await preview.menuOf('iPhone 17 Pro')).getByRole('group', { name: 'The buttons of iPhone 17 Pro' });
    await keys.getByRole('textbox', { name: 'Type on iPhone 17 Pro' }).fill('привет, it’s me');
    await keys.getByRole('button', { name: 'Type', exact: true }).click();
    await expect.poll(() => core.calls('idb')).toContain(`ui text --udid ${PHONE} -- привет, it’s me`);
    await expect(keys.getByRole('textbox', { name: 'Type on iPhone 17 Pro' })).toHaveValue('');
    await keys.getByRole('button', { name: 'Home' }).click();
    await expect.poll(() => core.calls('idb')).toContain(`ui button --udid ${PHONE} HOME`);
    // An iPhone has no Back and no Recent.
    await expect(keys.getByRole('button', { name: 'Back' })).toHaveCount(0);
    // Dark is the simulator's own setting, and the button says which was asked for last.
    const looks = (await preview.menuOf('iPhone 17 Pro')).getByRole('group', { name: 'How iPhone 17 Pro looks' });
    await expect(looks.getByRole('button', { name: 'As all' })).toHaveAttribute('aria-pressed', 'true');
    await looks.getByRole('button', { name: 'Dark' }).click();
    await expect.poll(() => asked(`simctl ui ${PHONE} appearance dark`)).toBe(1);
    await expect(looks.getByRole('button', { name: 'Dark' })).toHaveAttribute('aria-pressed', 'true');

    // The Simulator window is there as well: a button brings it forward.
    await (await preview.menuOf('iPhone 17 Pro')).getByRole('button', { name: 'Bring the Simulator forward' }).click();
    await expect.poll(() => asked(`open -a Simulator --args -CurrentDeviceUDID ${PHONE}`)).toBe(1);
    await preview.page.keyboard.press('Escape');

    // Reload loads the pages anew and opens the address again; another address is opened as soon as it is typed.
    expect(asked(`simctl openurl ${PHONE}`)).toBe(1);
    await preview.reloadButton.click();
    await expect.poll(() => asked(`simctl openurl ${PHONE}`)).toBe(2);
    await preview.show(`${shop.address}/cart`);
    // The same relay, pointed at the new page: what the page stored under its address stays.
    await expect.poll(() => standInNote(core.toolsDir, 'xcrun', `${PHONE}.url`)).toBe(`${relay}/cart`);
    expect(asked('simctl bootstatus')).toBe(1);

    // Taking it off the screen shuts down the simulator the core started, and no more pictures are taken.
    await (await preview.menuOf('iPhone 17 Pro')).getByRole('button', { name: 'Remove from the screen' }).click();
    await expect(device).toHaveCount(0);
    await expect.poll(() => simulatorRuns(core.toolsDir, PHONE)).toBe(false);
    const taken = asked('simctl io');
    await app.page.waitForTimeout(2500);
    expect(asked('simctl io')).toBe(taken);
    // The one that ran before was never touched.
    expect(simulatorRuns(core.toolsDir, PAD)).toBe(true);
    expect(asked(`simctl shutdown ${PAD}`)).toBe(0);
  });

  test('PV-24 a simulator that was running already stays on, and one the core started goes off with the window', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [
      { udid: PHONE, name: 'iPhone 17 Pro' },
      { udid: PAD, name: 'iPad Air', running: true },
    ]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const shutDown = () => core.calls('xcrun').filter((call) => call.startsWith('simctl shutdown')).length;

    // One that ran already: shown without being started, said to stay on, and left on.
    await preview.addDevices('iPad Air');
    const pad = preview.device('iPad Air', 'simulator');
    await expect(pad.getByRole('img', { name: 'The screen of iPad Air' })).toBeVisible();
    await expect(await preview.menuOf('iPad Air')).toContainText(
      'It was running already, so it stays on when you leave Preview.',
    );
    expect(core.calls('xcrun').some((call) => call.startsWith('simctl bootstatus'))).toBe(false);

    // Taken off the screen, it is still running.
    await (await preview.menuOf('iPad Air')).getByRole('button', { name: 'Remove from the screen' }).click();
    await expect(pad).toHaveCount(0);
    expect(simulatorRuns(core.toolsDir, PAD)).toBe(true);

    // One the core starts, and then the window is loaded anew, as when it is closed: the simulator goes off.
    await preview.addDevices('iPhone 17 Pro');
    await expect(preview.device('iPhone 17 Pro', 'simulator').getByRole('img')).toBeVisible();
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(true);
    await app.page.reload();
    await expect.poll(() => simulatorRuns(core.toolsDir, PHONE)).toBe(false);
    expect(shutDown()).toBe(1);
    expect(simulatorRuns(core.toolsDir, PAD)).toBe(true);
    // The window comes back with the pages and the simulator on the screen, off now: it waits for Start.
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    const phone = preview.device('iPhone 17 Pro', 'simulator');
    await expect(phone).toContainText('iPhone 17 Pro is off');
    await phone.getByRole('button', { name: 'Start iPhone 17 Pro' }).click();
    await expect(phone.getByRole('img', { name: 'The screen of iPhone 17 Pro' })).toBeVisible();
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(true);
  });

  test('PV-27 a simulator that stops answering is said to, and its last picture is not left on show', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air', running: true }]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.addDevices('iPad Air');
    const device = preview.device('iPad Air', 'simulator');
    const screen = device.getByRole('img', { name: 'The screen of iPad Air' });
    await expect(screen).toBeVisible();

    // Somebody shuts the simulator down behind the frame's back.
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air' }]);
    const said = device.getByRole('alert');
    await expect(said).toHaveText(
      'iPad Air gave no picture of its screen: Unable to lookup in current state: Shutdown. Is it still running?',
    );
    // The picture that was there is not its screen any more. After a few tries the frame says how it stands
    // now; nothing was shut down or started by it.
    await expect(screen).toHaveCount(0);
    await expect(device).toContainText('iPad Air is off');
    await expect(device.getByRole('button', { name: 'Start iPad Air' })).toBeVisible();
    await expect(said).toHaveText(/iPad Air gave no picture of its screen/);
    expect(core.calls('xcrun').filter((call) => /^simctl (shutdown|bootstatus)/.test(call))).toEqual([]);
  });

  test('PV-25 an Android emulator is given a way to the app, opens it and shows its screen; a phone on a cable is listed too', async ({
    app,
    core,
    project,
  }) => {
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    const preview = await openPreview(app, (await project()).dir, shop.address, '/login?next=1&tab=2');
    const port = shop.address.split(':')[1]!;

    // The emulator under the name it was given, and the phone on a cable under its own heading.
    await preview.openPicker();
    await expect(preview.devices('Android emulators').getByRole('listitem')).toHaveText([
      /^Pixel 9 API 35 Android 15\s*running$/,
    ]);
    await expect(preview.devices('Plugged in by USB').getByRole('listitem')).toHaveText([
      /^A phone on a cable Android 15\s*running$/,
    ]);
    await preview.pick('Pixel 9 API 35').check();
    await preview.picker.getByRole('button', { name: 'Done' }).click();

    const device = preview.device('Pixel 9 API 35', 'emulator');
    const screen = device.getByRole('img', { name: 'The screen of Pixel 9 API 35' });
    await expect(screen).toBeVisible();
    await expect
      .poll(() => screen.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
      .toEqual([54, 120]);
    const menu = await preview.menuOf('Pixel 9 API 35');
    await expect(menu).toContainText(
      'It was running already, so it stays on when you leave Preview. Press on its picture to tap, drag to swipe.',
    );
    await expect(menu.getByRole('button', { name: 'Bring the Simulator forward' })).toHaveCount(0);
    await preview.page.keyboard.press('Escape');

    // PV-31: a press on the picture lands on the emulator where it was made, in the pixels of its screen;
    // a drag is a swipe from where it began to where it ended.
    const did = (call: string) => expect.poll(() => core.calls('adb')).toContain(`-s emulator-5554 shell ${call}`);
    const box = await drawnBox(screen);
    const middle = wholePixel(box, 27, 60);
    await app.page.mouse.click(middle.x, middle.y);
    await did(`input tap ${middle.pixel}`);
    const [from, to] = [wholePixel(box, 27, 90), wholePixel(box, 27, 30)];
    await app.page.mouse.move(from.x, from.y);
    await app.page.mouse.down();
    await app.page.mouse.move(from.x, Math.round((from.y + to.y) / 2), { steps: 3 });
    await app.page.mouse.move(to.x, to.y, { steps: 3 });
    await app.page.mouse.up();
    await did(`input swipe ${from.pixel} ${to.pixel} 250`);
    // Typed text goes with Enter in the field; the buttons are the emulator's own.
    const keys = (await preview.menuOf('Pixel 9 API 35')).getByRole('group', { name: 'The buttons of Pixel 9 API 35' });
    const field = keys.getByRole('textbox', { name: 'Type on Pixel 9 API 35' });
    await expect(keys.getByRole('button', { name: 'Type', exact: true })).toBeDisabled();
    await field.fill('shop at 5');
    await field.press('Enter');
    await did("input text 'shop%sat%s5'");
    await expect(field).toHaveValue('');
    for (const [name, code] of [
      ['Back', 'KEYCODE_BACK'],
      ['Home', 'KEYCODE_HOME'],
      ['Recent', 'KEYCODE_APP_SWITCH'],
      ['Enter', 'KEYCODE_ENTER'],
      ['Delete the letter before the cursor', 'KEYCODE_DEL'],
    ]) {
      await keys.getByRole('button', { name: name!, exact: true }).click();
      await did(`input keyevent ${code}`);
    }
    await (
      await preview.menuOf('Pixel 9 API 35')
    )
      .getByRole('group', { name: 'How Pixel 9 API 35 looks' })
      .getByRole('button', { name: 'Dark' })
      .click();
    await did('cmd uimode night yes');
    // What an emulator cannot take is said, and the text stays in the field to be changed.
    await field.fill('привет');
    await field.press('Enter');
    await expect(device.getByRole('alert')).toContainText('An emulator takes only plain Latin letters');
    await expect(field).toHaveValue('привет');
    await preview.page.keyboard.press('Escape');

    // "localhost" on the emulator is the emulator: the app's port is passed on to this computer, and so is
    // the port of the relay the app is opened through (DV-09), and the address is opened there as one word.
    const calls = core.calls('adb');
    expect(calls).toContain(`-s emulator-5554 reverse tcp:${port} tcp:${port}`);
    const opened = standInNote(core.toolsDir, 'adb', 'emulator-5554.url');
    expect(opened).toMatch(/^'http:\/\/localhost:\d+\/login\?next=1&tab=2'$/);
    const relay = new URL(opened.slice(1, -1)).port;
    expect(relay).not.toBe(port);
    expect(calls).toContain(`-s emulator-5554 reverse tcp:${relay} tcp:${relay}`);
    expect(calls).toContain(`-s emulator-5554 shell am start -a android.intent.action.VIEW -d ${opened}`);
    expect(standInNote(core.toolsDir, 'adb', 'emulator-5554.reverse')).toBe(
      `UsbFfs tcp:${port} tcp:${port}\nUsbFfs tcp:${relay} tcp:${relay}`,
    );
    await expect
      .poll(() => core.calls('adb').filter((call) => call.endsWith('exec-out screencap -p')).length)
      .toBeGreaterThan(1);

    // Leaving the Preview takes the way to the port back.
    await app.showView('Code');
    await expect.poll(() => standInNote(core.toolsDir, 'adb', 'emulator-5554.reverse')).toBe('');
    expect(core.calls('adb')).toContain(`-s emulator-5554 reverse --remove tcp:${port}`);
    expect(core.calls('adb')).toContain(`-s emulator-5554 reverse --remove tcp:${relay}`);
  });

  test('PV-26 a missing tool, no device and no running app are each said in a sentence, and no screen is shown', async ({
    app,
    core,
    project,
  }) => {
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const again = preview.picker.getByRole('button', { name: 'Look again' });
    const ios = preview.picker.getByRole('region', { name: 'iOS simulators on this Mac' });
    const android = preview.picker.getByRole('region', { name: 'Android virtual devices' });

    // Xcode is there and has no simulator.
    await preview.openPicker();
    await expect(ios).toContainText(
      'Xcode has no iOS simulator yet: add one in Xcode under Window, Devices and Simulators.',
    );
    // "Look again" finds one that was added meanwhile.
    setSimulators(core.toolsDir, [{ udid: PHONE, name: 'iPhone 17 Pro' }]);
    await again.click();
    await expect(preview.devices('iOS 27.0').getByRole('listitem')).toHaveCount(1);
    // With no app running, a simulator put on the screen says so, and is not started for nothing.
    await preview.show('');
    await expect(preview.view.getByRole('heading', { name: 'Nothing is running' })).toBeVisible();
    await preview.pick('iPhone 17 Pro').check();
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    const phone = preview.device('iPhone 17 Pro', 'simulator');
    await expect(phone).toContainText('Nothing is running yet. It opens the app here once one runs.');
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(false);
    await expect(preview.reloadButton).toBeDisabled();
    // Xcode itself is not there.
    rmSync(path.join(core.toolsDir, 'xcrun'));
    await preview.openPicker();
    await again.click();
    await expect(ios).toContainText(
      'The iOS simulator needs Xcode on this Mac: install it from the App Store and open it once.',
    );
    // PV-40: what to do about it stands under the sentence, step by step, with the command to copy.
    const forIos = ios.getByRole('list', { name: 'How to get a simulator' });
    await expect(forIos.getByRole('listitem')).toHaveCount(3);
    await expect(forIos).toContainText('sudo xcode-select -s /Applications/Xcode.app/Contents/Developer');

    // No emulator runs and the Device Manager has none to start; then adb itself is not there.
    // A phone on a cable is listed under its own heading, and does not stand in for an emulator.
    await expect(android).toContainText(
      'Android has no emulator yet: make one in the Device Manager of Android Studio.',
    );
    await expect(preview.devices('Plugged in by USB').getByRole('listitem')).toHaveCount(1);
    rmSync(path.join(core.toolsDir, 'adb'));
    await again.click();
    await expect(android).toContainText(
      'The Android emulator needs adb, which comes with Android Studio (SDK Platform-Tools in its SDK Manager).',
    );
    await expect(android).toContainText('None. A phone with USB debugging on shows here.');
    const forAndroid = android.getByRole('list', { name: 'How to get an emulator' });
    await expect(forAndroid).toContainText('brew install --cask android-commandlinetools');
    await expect(forAndroid).toContainText('avdmanager create avd -n Pixel_7');
    await expect(
      forAndroid.getByRole('button', { name: 'Copy the command: sdkmanager "platform-tools" "emulator"' }),
    ).toBeVisible();
    await expect(preview.view.getByRole('img', { name: /^The screen of/ })).toHaveCount(0);
  });

  test('PV-29 an Android emulator that is off is started when it is ticked and shut down again when it is taken off', async ({
    app,
    core,
    project,
  }) => {
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    setAvds(core.toolsDir, ['Pixel_9_API_35', 'Tablet_API_34']);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const started = (call: string) => core.calls('emulator').filter((one) => one.startsWith(call)).length;

    // The one that runs, then the one the Device Manager knows and nobody started. Looking starts nothing.
    await preview.openPicker();
    await expect(preview.devices('Android emulators').getByRole('listitem')).toHaveText([
      /^Pixel 9 API 35 Android 15\s*running$/,
      /^Tablet API 34 Android\s*off$/,
    ]);
    expect(started('-avd')).toBe(0);

    await preview.pick('Tablet API 34').check();
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    const device = preview.device('Tablet API 34', 'emulator');
    await expect(device.getByRole('img', { name: 'The screen of Tablet API 34' })).toBeVisible();
    await expect(await preview.menuOf('Tablet API 34')).toContainText(
      'Started here: it shuts down when you leave Preview.',
    );
    await preview.page.keyboard.press('Escape');
    expect(core.calls('emulator')).toContain('-avd Tablet_API_34');
    // Once up, the bar says it runs.
    await expect(preview.status).toContainText('1 running');
    // Reload opens the address again on the emulator that runs by now: it is not started twice.
    await preview.reloadButton.click();
    await expect
      .poll(() => core.calls('adb').filter((call) => call.startsWith('-s emulator-5556 shell am start')).length)
      .toBe(2);
    expect(started('-avd')).toBe(1);

    // Taking it off the screen shuts down what the core started, and only that.
    await (await preview.menuOf('Tablet API 34')).getByRole('button', { name: 'Remove from the screen' }).click();
    await expect.poll(() => core.calls('adb')).toContain('-s emulator-5556 emu kill');
    expect(core.calls('adb')).not.toContain('-s emulator-5554 emu kill');
  });

  test('PV-35 an app the task built for the simulator is found, installed on the simulator on the screen and started', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [
      { udid: PHONE, name: 'iPhone 17 Pro' },
      { udid: PAD, name: 'iPad Air', running: true },
    ]);
    // An app of its own: nothing runs on this computer, and no address is ever typed.
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    await app.showView('Preview');
    const preview = new Preview(app);
    const asked = (start: string) => core.calls('xcrun').filter((call) => call.startsWith(start)).length;
    await expect(preview.view.getByRole('heading', { name: 'Nothing is running' })).toBeVisible();
    await preview.addDevices('iPhone 17 Pro');
    const device = preview.device('iPhone 17 Pro', 'simulator');

    // A device shows the app that runs here until it is told otherwise, and none runs: it is not started.
    await expect(device).toContainText('Nothing is running yet');
    const shows = (await preview.menuOf('iPhone 17 Pro')).getByRole('group', { name: 'What iPhone 17 Pro shows' });
    await expect(shows.getByRole('button', { name: 'Running app' })).toHaveAttribute('aria-pressed', 'true');
    await shows.getByRole('button', { name: 'Built app' }).click();
    await preview.page.keyboard.press('Escape');

    // Nothing was built yet: the frame says where it looked and how one is built, and nothing can be installed.
    const builds = device.getByRole('group', { name: 'What to install' });
    await expect(builds).toContainText('No app built for the simulator was found');
    const install = device.getByRole('button', { name: 'Install on iPhone 17 Pro' });
    await expect(install).toHaveText('Start, install and show');
    await expect(install).toBeDisabled();
    await expect(device).toContainText('Nothing is built here: the task, or you, build it first.');
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(false);

    // The task builds one, for a simulator and for a phone itself. Only the first is for a simulator.
    const products = 'build/Build/Products';
    const built = writeBuiltApp(folder, `${products}/Debug-iphonesimulator/Shop.app`, 'com.example.shop');
    writeBuiltApp(folder, `${products}/Debug-iphoneos/Shop.app`, 'com.example.shop');
    await device.getByRole('button', { name: 'Look again for builds for iPhone 17 Pro' }).click();
    const found = builds.getByRole('radio', { name: /^Shop\.app/ });
    await expect(found).toHaveCount(1);
    await expect(found).toBeChecked();
    await expect(builds).toContainText('build/Build/Products/Debug-iphonesimulator · built just now');
    // Looking built nothing and installed nothing.
    expect(asked('simctl install')).toBe(0);

    // The simulator that is off is started, the build is installed on it and the app is started.
    await install.click();
    await expect(device.getByRole('img', { name: 'The screen of iPhone 17 Pro' })).toBeVisible();
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(true);
    expect(standInNote(core.toolsDir, 'xcrun', `${PHONE}.installed`)).toBe(built);
    expect(standInNote(core.toolsDir, 'xcrun', `${PHONE}.launched`)).toBe('com.example.shop');
    expect(asked('simctl openurl')).toBe(0);
    const menu = await preview.menuOf('iPhone 17 Pro');
    await expect(menu).toContainText('Shop.app on iPhone 17 Pro');
    await expect(menu).toContainText('com.example.shop');
    await expect(menu).toContainText('Started here: it shuts down when you leave Preview.');
    await expect(menu).toContainText('Shop.app stays installed on it.');
    await preview.page.keyboard.press('Escape');

    // Reload is "install it again": what the task built since goes onto the simulator as it is.
    const again = preview.view.getByRole('button', { name: 'Install the app again' });
    await expect(again).toBeEnabled();
    await again.click();
    await expect.poll(() => asked('simctl install')).toBe(2);
    await expect.poll(() => standInNote(core.toolsDir, 'xcrun', `${PHONE}.launches`)).toBe('2');
    expect(asked('simctl bootstatus')).toBe(1);

    // Taken off the screen and put back, the choice still stands; the simulator the core started went off.
    await (await preview.menuOf('iPhone 17 Pro')).getByRole('button', { name: 'Remove from the screen' }).click();
    await expect.poll(() => simulatorRuns(core.toolsDir, PHONE)).toBe(false);
    expect(asked('simctl uninstall')).toBe(0);
    await preview.addDevices('iPhone 17 Pro');
    await expect(device.getByRole('group', { name: 'What to install' })).toBeVisible();

    // A path that was typed and is no build is refused in words, and nothing is started or installed for it.
    await builds.getByRole('textbox', { name: 'The path of an app built for the simulator' }).fill('README.md');
    await expect(builds.getByRole('radio', { name: 'Another, by its path' })).toBeChecked();
    await install.click();
    await expect(device.getByRole('alert')).toContainText(
      'README.md is not an app built for the simulator: that is a folder whose name ends in .app, with an Info.plist right in it.',
    );
    expect(asked('simctl install')).toBe(2);
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(false);

    // The other choice is the app that runs here, and still none does.
    await (
      await preview.menuOf('iPhone 17 Pro')
    )
      .getByRole('group', { name: 'What iPhone 17 Pro shows' })
      .getByRole('button', { name: 'Running app' })
      .click();
    await preview.page.keyboard.press('Escape');
    await expect(device).toContainText('Nothing is running yet');
    await expect(preview.reloadButton).toBeDisabled();
  });

  test('PV-44 an .apk the task built is installed on the emulator and started, and what adb refuses is said in its words', async ({
    app,
    core,
    project,
  }) => {
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    const apk = writeBuiltApk(folder, 'android/app/build/outputs/apk/debug/app-debug.apk', 'com.example.shop.debug');
    // The tests of the app are an .apk too, and nothing to show.
    writeBuiltApk(folder, 'android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
    await app.showView('Preview');
    const preview = new Preview(app);
    await preview.addDevices('Pixel 9 API 35');
    const asked = (part: string) => core.calls('adb').filter((call) => call.includes(part)).length;
    const device = preview.device('Pixel 9 API 35', 'emulator');

    await (
      await preview.menuOf('Pixel 9 API 35')
    )
      .getByRole('group', { name: 'What Pixel 9 API 35 shows' })
      .getByRole('button', { name: 'Built app' })
      .click();
    await preview.page.keyboard.press('Escape');
    const builds = device.getByRole('group', { name: 'What to install' });
    await expect(builds.getByRole('radio')).toHaveCount(2);
    await expect(builds.getByRole('radio', { name: /^app-debug\.apk/ })).toBeChecked();
    await expect(builds).toContainText('android/app/build/outputs/apk/debug · built just now');

    await device.getByRole('button', { name: 'Install on Pixel 9 API 35' }).click();
    await expect(device.getByRole('img', { name: 'The screen of Pixel 9 API 35' })).toBeVisible();
    expect(core.calls('adb')).toContain(`-s emulator-5554 install -r -t ${apk}`);
    expect(core.calls('adb')).toContain(
      '-s emulator-5554 shell monkey -p com.example.shop.debug -c android.intent.category.LAUNCHER 1',
    );
    // An app that runs on the emulator itself needs no way to a port of this computer.
    expect(asked(' reverse tcp:')).toBe(0);
    const menu = await preview.menuOf('Pixel 9 API 35');
    await expect(menu).toContainText('app-debug.apk on Pixel 9 API 35');
    await expect(menu).toContainText(
      'It was running already, so it stays on when you leave Preview. Press on its picture to tap, drag to swipe. app-debug.apk stays installed on it.',
    );
    await preview.page.keyboard.press('Escape');

    // The emulator refuses the next build: adb's own words, and the screen that was on show stays.
    writeFileSync(path.join(core.toolsDir, 'state', 'adb', 'will-not-install'), '');
    await preview.view.getByRole('button', { name: 'Install the app again' }).click();
    await expect(device.getByRole('alert')).toHaveText(
      'Pixel 9 API 35 did not take app-debug.apk. adb said: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match newer version]',
    );
    await expect(device.getByRole('img', { name: 'The screen of Pixel 9 API 35' })).toBeVisible();
    expect(asked(' uninstall')).toBe(0);
  });

  test('PV-42 the pages and the devices are one tab, "App": every frame stands on one screen at one scale', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air', running: true }]);
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const tabs = preview.view.getByRole('group', { name: 'What to preview on' });
    // The kinds the project has something for, and behind "More" the ones it has nothing for.
    await expect(tabs.getByRole('button')).toHaveText(['App', 'API', 'Database', 'Jobs', 'Infra', 'More']);
    await expect(tabs.getByRole('button', { name: 'App' })).toHaveAttribute('aria-pressed', 'true');
    await expect(preview.bar).toContainText('Devices 2');
    await expect(preview.view.locator('iframe')).toHaveCount(2);

    // The simulator and the emulator come beside the pages: all of them on the screen, none of it scrolling.
    await preview.addDevices('iPad Air', 'Pixel 9 API 35');
    await expect(preview.bar).toContainText('Devices 4');
    await expect(preview.bar.getByRole('group', { name: 'On the screen' }).getByRole('button')).toHaveText([
      '320',
      '768',
      'iPad Air',
      'Pixel 9 API 35',
    ]);
    await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();
    await expect(preview.device('Pixel 9 API 35', 'emulator').getByRole('img')).toBeVisible();
    await expect(preview.view.locator('iframe')).toHaveCount(2);
    await expect(preview.status).toContainText('2 running');
    const stage = preview.view.locator('.preview-stage');
    await expect
      .poll(() => stage.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1))
      .toBe(true);
    // One scale for all, named once.
    await expect(preview.status.getByText(/^Shown at \d+%$/)).toBeVisible();

    // Something else of the task is looked at: no bar, no frames. "App" comes back to the same.
    await tabs.getByRole('button', { name: 'API' }).click();
    await expect(preview.bar).toHaveCount(0);
    await tabs.getByRole('button', { name: 'App' }).click();
    await expect(preview.bar.getByRole('group', { name: 'On the screen' }).getByRole('button')).toHaveText([
      '320',
      '768',
      'iPad Air',
      'Pixel 9 API 35',
    ]);
    await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();

    // The pages can all go; the devices stay, and the tools of the page wait for a page.
    await preview.openWidths();
    await preview.chip(320).uncheck();
    await preview.chip(768).uncheck();
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    await expect(preview.view.locator('iframe')).toHaveCount(0);
    await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();
    await expect(preview.tool('Pick an element')).toBeDisabled();
  });

  test('PV-32 on a Mac without idb a simulator says what tapping needs, and its picture takes no press', async ({
    app,
    core,
    project,
  }) => {
    rmSync(path.join(core.toolsDir, 'idb'));
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air', running: true }]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.addDevices('iPad Air');
    const device = preview.device('iPad Air', 'simulator');
    const screen = device.getByRole('img', { name: 'The screen of iPad Air' });
    await expect(screen).toBeVisible();
    const menu = await preview.menuOf('iPad Air');
    await expect(menu).toContainText('Tapping a simulator from here needs idb on this Mac');
    await expect(menu).toContainText("Until then, tap and type in the Simulator's own window.");
    await expect(menu.getByRole('group', { name: 'The buttons of iPad Air' })).toHaveCount(0);
    // Turning it is idb's too.
    await expect(menu.getByRole('button', { name: 'Rotate' })).toHaveCount(0);
    await preview.page.keyboard.press('Escape');
    await screen.click();
    await expect(device.getByRole('alert')).toHaveCount(0);
    // How it looks is Xcode's own to change, with or without idb.
    await (
      await preview.menuOf('iPad Air')
    )
      .getByRole('group', { name: 'How iPad Air looks' })
      .getByRole('button', { name: 'Light' })
      .click();
    await expect.poll(() => core.calls('xcrun')).toContain(`simctl ui ${PAD} appearance light`);
    await (await preview.menuOf('iPad Air')).getByRole('button', { name: 'Bring the Simulator forward' }).click();
    await expect.poll(() => core.calls('xcrun')).toContain(`open -a Simulator --args -CurrentDeviceUDID ${PAD}`);
  });
});

test.describe('All devices on one screen', () => {
  test.use({ freshCore: true });
  let shop: TestApp;
  test.beforeEach(async () => {
    shop = await startPage();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => shop.server.close(resolve));
  });

  const PHONE = 'AAAA-1111';
  const PAD = 'BBBB-2222';
  /** The names of the frames on the screen, as the Devices bar says them, in the order they stand. */
  const chips = (preview: Preview) => preview.bar.getByRole('group', { name: 'On the screen' }).getByRole('button');

  test('DV-01 several simulators and an emulator stand on the screen at once, each pictured and let go by itself', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [
      { udid: PHONE, name: 'iPhone 17 Pro' },
      { udid: PAD, name: 'iPad Air', running: true },
    ]);
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    const pictures = (udid: string) =>
      core.calls('xcrun').filter((call) => call.startsWith(`simctl io ${udid} screenshot`)).length;

    await preview.addDevices('iPhone 17 Pro', 'iPad Air', 'Pixel 9 API 35');
    for (const [name, kind] of [
      ['iPhone 17 Pro', 'simulator'],
      ['iPad Air', 'simulator'],
      ['Pixel 9 API 35', 'emulator'],
    ] as const) {
      await expect(preview.device(name, kind).getByRole('img', { name: `The screen of ${name}` })).toBeVisible();
    }
    // Each device has a picture of its own, asked for again and again.
    await expect.poll(() => pictures(PHONE)).toBeGreaterThan(1);
    await expect.poll(() => pictures(PAD)).toBeGreaterThan(1);
    await expect
      .poll(() => core.calls('adb').filter((call) => call.endsWith('exec-out screencap -p')).length)
      .toBeGreaterThan(1);
    // The bar names each in the order it stands, and the line under the frames how they stand.
    await expect(chips(preview)).toHaveText(['320', '768', 'iPhone 17 Pro', 'iPad Air', 'Pixel 9 API 35']);
    await expect(preview.status).toContainText('3 running');
    await expect(preview.bar).toContainText('Devices 5');

    // A hidden frame keeps its place and its device, and takes no pictures while it is hidden.
    await (await preview.menuOf('iPhone 17 Pro')).getByRole('button', { name: 'Hide from the screen' }).click();
    await expect(preview.device('iPhone 17 Pro', 'simulator')).toBeHidden();
    await expect(preview.bar).toContainText('Devices 4');
    const hiddenAt = pictures(PHONE);
    await app.page.waitForTimeout(2500);
    expect(pictures(PHONE)).toBeLessThanOrEqual(hiddenAt + 1);
    expect(simulatorRuns(core.toolsDir, PHONE)).toBe(true);
    // Its chip brings it back.
    await preview.bar.getByRole('button', { name: 'Show iPhone 17 Pro' }).click();
    await expect(preview.device('iPhone 17 Pro', 'simulator').getByRole('img')).toBeVisible();
    await expect.poll(() => pictures(PHONE)).toBeGreaterThan(hiddenAt + 1);

    // One taken off the screen is let go; the others go on.
    await (await preview.menuOf('iPad Air')).getByRole('button', { name: 'Remove from the screen' }).click();
    await expect(preview.device('iPad Air', 'simulator')).toHaveCount(0);
    const phoneNow = pictures(PHONE);
    await expect.poll(() => pictures(PHONE)).toBeGreaterThan(phoneNow);
    expect(simulatorRuns(core.toolsDir, PAD)).toBe(true);

    // Leaving the Preview lets every device go: the one the core started goes off, the others stay as they were.
    await app.showView('Code');
    await expect.poll(() => simulatorRuns(core.toolsDir, PHONE)).toBe(false);
    expect(simulatorRuns(core.toolsDir, PAD)).toBe(true);
    expect(core.calls('adb')).not.toContain('-s emulator-5554 emu kill');
  });

  test('DV-02 Add devices offers the widths, every simulator by its system, the emulators and what is on a cable', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [
      { udid: 'OLD-16', name: 'iPhone 16', running: true, runtime: 'iOS-18-6' },
      { udid: 'NEW-18', name: 'iPhone 18 Pro' },
      { udid: 'WATCH-1', name: 'Apple Watch Series 11 (46mm)', running: true, runtime: 'watchOS-12-0' },
    ]);
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9' }]);
    setAvds(core.toolsDir, ['Pixel_9', 'Pixel_Tablet']);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.openPicker();

    // The widths: phones, tablet, laptop, desktops and wide.
    await expect(preview.widths.getByRole('checkbox')).toHaveCount(7);
    // The simulators under the system they run, the newest first, a watch after the phones.
    const ios = preview.picker.getByRole('region', { name: 'iOS simulators on this Mac' });
    await expect(ios.getByRole('list')).toHaveCount(3);
    await expect(ios.locator('h4')).toHaveText(['iOS 27.0', 'iOS 18.6', 'watchOS 12.0']);
    await expect(preview.devices('Android emulators').getByRole('listitem')).toHaveText([
      /^Pixel 9 Android 15\s*running$/,
      /^Pixel Tablet Android\s*off$/,
    ]);
    await expect(preview.devices('Plugged in by USB').getByRole('listitem')).toHaveCount(1);
    await expect(preview.picker).toContainText('2 on screen');

    // Finding narrows every list at once.
    await preview.picker.getByRole('searchbox', { name: 'Find a device or a width' }).fill('watch');
    await expect(preview.picker.getByRole('checkbox')).toHaveCount(1);
    await preview.picker.getByRole('searchbox', { name: 'Find a device or a width' }).fill('');

    // A watch has no browser: it is started and its own screen is shown, nothing is opened on it.
    await preview.pick('Apple Watch Series 11 (46mm)').check();
    await preview.chip(375).check();
    await expect(preview.picker).toContainText('4 on screen');
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    const watch = preview.device('Apple Watch Series 11 (46mm)', 'simulator');
    await expect(watch.getByRole('img', { name: 'The screen of Apple Watch Series 11 (46mm)' })).toBeVisible();
    expect(core.calls('xcrun').filter((call) => call.startsWith('simctl openurl'))).toEqual([]);
    await expect(
      (await preview.menuOf('Apple Watch Series 11 (46mm)')).getByRole('group', {
        name: 'What Apple Watch Series 11 (46mm) shows',
      }),
    ).toContainText('Its own screen');
    await preview.page.keyboard.press('Escape');
    await expect(preview.pageIn('Phone 375').locator('#vw')).toHaveText('375');

    // Unticked, it leaves the screen.
    await preview.openPicker();
    await preview.pick('Apple Watch Series 11 (46mm)').uncheck();
    await expect(watch).toHaveCount(0);
  });

  test('DV-03 what is on the screen is saved as a set of the project and shown again, in place of what is there or added to it', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air', running: true }]);
    const proj = await project();
    const preview = await openPreview(app, proj.dir, shop.address);
    await preview.addDevices('iPad Air');
    await preview.bar.getByRole('button', { name: 'Sets' }).click();
    const sets = preview.view.getByRole('dialog', { name: 'Sets of devices' });
    await expect(sets).toContainText('3 now: 2 widths, 1 Apple');
    await sets.getByRole('textbox', { name: 'Save what is on screen as a set' }).fill('Small screens');
    await sets.getByRole('button', { name: 'Save set' }).click();
    const saved = sets.getByRole('list', { name: 'Saved sets' }).getByRole('listitem');
    await expect(saved).toHaveText([/^Small screens\s*All 3 that are on screen\s*On screen/]);

    // Another screen: the wide page alone, saved as a set of its own.
    await preview.openWidths();
    await preview.chip(1600).check();
    await preview.chip(320).uncheck();
    await preview.chip(768).uncheck();
    await preview.pick('iPad Air').uncheck();
    await preview.picker.getByRole('button', { name: 'Done' }).click();
    await expect(chips(preview)).toHaveText(['1600']);
    await preview.bar.getByRole('button', { name: 'Sets' }).click();
    await sets.getByRole('textbox', { name: 'Save what is on screen as a set' }).fill('Wide');
    await sets.getByRole('button', { name: 'Save set' }).click();
    await expect(saved).toHaveCount(2);
    await expect(saved.nth(0)).toContainText('320, 768, iPad Air');

    // Shown in place of what is there: the set's frames, and only them.
    await sets.getByRole('button', { name: 'Show the set Small screens' }).click();
    await expect(chips(preview)).toHaveText(['320', '768', 'iPad Air']);
    await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();
    // Added to what is there.
    await sets
      .getByRole('group', { name: 'When you show a set' })
      .getByRole('button', { name: 'Add it to these' })
      .click();
    await sets.getByRole('button', { name: 'Show the set Wide' }).click();
    await expect(chips(preview)).toHaveText(['320', '768', '1600', 'iPad Air']);

    // The sets are the project's: another task of it has them too.
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), project: proj.name });
    await app.showView('Preview');
    const other = new Preview(app);
    await other.bar.getByRole('button', { name: 'Sets' }).click();
    const theirs = other.view.getByRole('dialog', { name: 'Sets of devices' });
    await expect(theirs.getByRole('list', { name: 'Saved sets' }).getByRole('listitem')).toHaveCount(2);
    await theirs.getByRole('button', { name: 'Remove the set Wide' }).click();
    await expect(theirs.getByRole('list', { name: 'Saved sets' }).getByRole('listitem')).toHaveText([/^Small screens/]);
  });

  test('DV-04 frames are moved by their handle, with the mouse or the arrow keys, pinned first or hidden, and the order is the project’s', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air', running: true }]);
    const proj = await project();
    const preview = await openPreview(app, proj.dir, shop.address);
    await preview.addDevices('iPad Air');
    await expect(chips(preview)).toHaveText(['320', '768', 'iPad Air']);

    // With the keyboard: the handle, then an arrow. The handle keeps the keyboard, and the move is said.
    const handle = preview.device('iPad Air', 'simulator').getByRole('button', { name: 'Move iPad Air' });
    await handle.focus();
    await app.page.keyboard.press('ArrowLeft');
    await expect(chips(preview)).toHaveText(['320', 'iPad Air', '768']);
    await expect(handle).toBeFocused();
    await expect(preview.status.getByRole('status')).toHaveText('iPad Air is now 2 of 3');

    // With the mouse: Phone 320 is dragged by its handle past Tablet 768.
    const grip = preview.frame('Phone 320').getByRole('button', { name: 'Move Phone 320' });
    const from = (await grip.boundingBox())!;
    const past = (await preview.frame('Tablet 768').boundingBox())!;
    await app.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(past.x + past.width * 0.8, past.y + past.height / 2, { steps: 8 });
    await expect(preview.view.getByText('Put after Tablet 768')).toBeVisible();
    await app.page.mouse.up();
    await expect(chips(preview)).toHaveText(['iPad Air', '768', '320']);

    // The order beside the frames: pinned first, then the rest; a hidden frame keeps its place.
    await preview.bar.getByRole('button', { name: 'Order', exact: true }).click();
    const order = preview.view.getByRole('complementary', { name: 'Order on screen' });
    await expect(order.getByRole('list', { name: 'In this order' }).getByRole('listitem')).toHaveCount(3);
    await order.getByRole('button', { name: 'Pin Tablet 768' }).click();
    await expect(chips(preview)).toHaveText(['768', 'iPad Air', '320']);
    await expect(order.getByRole('list', { name: 'Pinned first' })).toContainText('768');
    await order.getByRole('button', { name: 'Hide iPad Air' }).click();
    await expect(preview.device('iPad Air', 'simulator')).toBeHidden();
    await expect(order.getByRole('list', { name: 'Hidden' })).toContainText('iPad Air');
    await expect(preview.bar).toContainText('Devices 2');
    await order.getByRole('button', { name: 'Show iPad Air' }).click();
    await expect(preview.device('iPad Air', 'simulator')).toBeVisible();
    // By kind: the widths, then Apple, then Android; the pinned one stays first.
    await order.getByRole('button', { name: 'By kind' }).click();
    await expect(chips(preview)).toHaveText(['768', '320', 'iPad Air']);
    await order.getByRole('button', { name: 'Done' }).click();
    await expect(order).toHaveCount(0);

    // The order is the project's: another task of it shows its frames the same way.
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), project: proj.name });
    await app.showView('Preview');
    const other = new Preview(app);
    await other.show(shop.address);
    await expect(other.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(chips(other)).toHaveText(['768', '320']);
  });

  test('DV-05 Mirror repeats what is done in the frame that leads in the frames that follow, by the element and never by the place', async ({
    app,
    project,
  }) => {
    const settings = await startMirrorPage();
    try {
      const preview = await openPreview(app, (await project()).dir, shop.address);
      await preview.show(`${settings.address}/settings/security`);
      await preview.openWidths();
      await preview.chip(1200).check();
      await preview.picker.getByRole('button', { name: 'Done' }).click();
      for (const frame of ['Phone 320', 'Tablet 768', 'Desktop 1200']) {
        await expect(preview.pageIn(frame).getByRole('heading', { name: 'Security settings' })).toBeVisible();
      }
      const did = (frame: string) => preview.pageIn(frame).locator('#did');

      await preview.bar.getByRole('button', { name: 'Mirror', exact: true }).click();
      const mirror = preview.view.getByRole('region', { name: 'Mirror' });
      await expect(mirror).toContainText('Phone 320 leads');
      await expect(mirror).toContainText(
        'A simulator or an emulator opens the app through the preview and follows like a frame',
      );
      await expect(preview.frame('Tablet 768').getByRole('checkbox', { name: 'Tablet 768 follows' })).toBeChecked();
      await expect(preview.status).toContainText('Phone 320 leads · 2 follow');

      // The narrow page puts its rows in another order: the Edit of Password policy is found by its row.
      const phone = preview.pageIn('Phone 320');
      await phone.locator('section', { hasText: 'Password policy' }).getByRole('button', { name: 'Edit' }).click();
      await expect(did('Tablet 768')).toHaveText('edit Password policy');
      await expect(did('Desktop 1200')).toHaveText('edit Password policy');
      await expect(mirror.getByRole('status')).toContainText('Clicked Edit on Password policy · repeated on 2 of 2');
      // What is typed and ticked is done in the same field; what was typed is not said.
      await phone.getByRole('spinbutton', { name: 'Minimum length' }).fill('16');
      await expect(preview.pageIn('Tablet 768').getByRole('spinbutton', { name: 'Minimum length' })).toHaveValue('16');
      await expect(mirror.getByRole('status')).toContainText('Typed in Minimum length');
      // The line starts with the time it happened, which may hold the same digits: it is left out.
      const said = async () =>
        (await mirror.getByRole('status').innerText()).replace(/^\s*\d{1,2}:\d{2}(:\d{2})?\s*/, '');
      await expect.poll(said).not.toContain('16');
      await phone.getByRole('checkbox', { name: 'A digit' }).check();
      await expect(preview.pageIn('Desktop 1200').getByRole('checkbox', { name: 'A digit' })).toBeChecked();

      // A frame that does not follow is kept as it was, to compare with.
      await preview.frame('Desktop 1200').getByRole('checkbox', { name: 'Desktop 1200 follows' }).uncheck();
      await phone.getByRole('button', { name: 'Save' }).click();
      await expect(did('Tablet 768')).toContainText('saved Password policy');
      await expect(mirror.getByRole('status')).toContainText('Clicked Save on Password policy · repeated on 1 of 1');
      await expect(did('Desktop 1200')).not.toContainText('saved');

      // Another frame leads. What only it has is not there in the others, and they say so.
      await preview.frame('Desktop 1200').getByRole('button', { name: 'Lead from Desktop 1200' }).click();
      await expect(mirror).toContainText('Desktop 1200 leads');
      await preview.pageIn('Desktop 1200').getByRole('button', { name: 'Export sign-ins' }).click();
      await expect(mirror.getByRole('status')).toContainText('repeated on 0 of 2');
      await expect(mirror.getByRole('status')).toContainText('Phone 320: no such button');
      await expect(mirror.getByRole('status')).toContainText('Tablet 768: no such button');
      // Another page of the app, reached without loading anew, is reached in the others too.
      await preview.pageIn('Desktop 1200').getByRole('link', { name: 'Members' }).click();
      await expect(did('Phone 320')).toContainText('members');
      await expect.poll(() => phone.locator('body').evaluate(() => location.pathname)).toBe('/settings/members');
      await mirror.getByRole('button', { name: /^History/ }).click();
      await expect(mirror.getByRole('list', { name: 'What was repeated' }).getByRole('listitem')).not.toHaveCount(0);

      // Paused, nothing is repeated; stopped, the frames are on their own again.
      await mirror.getByRole('button', { name: 'Pause' }).click();
      await preview
        .pageIn('Desktop 1200')
        .locator('section', { hasText: 'Session length' })
        .getByRole('button', { name: 'Edit' })
        .click();
      await app.page.waitForTimeout(800);
      await expect(did('Tablet 768')).not.toContainText('Session length');
      await mirror.getByRole('button', { name: 'Stop' }).click();
      await expect(mirror).toHaveCount(0);
      await expect(preview.frame('Tablet 768').getByRole('checkbox', { name: 'Tablet 768 follows' })).toHaveCount(0);
    } finally {
      await new Promise((resolve) => settings.server.close(resolve));
    }
  });

  test('DV-06 the frames are fitted all on the screen, in one row to scroll sideways, or one at a time', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [{ udid: PAD, name: 'iPad Air', running: true }]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.addDevices('iPad Air');
    await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();
    await expect(preview.fit('All on screen')).toHaveAttribute('aria-pressed', 'true');
    const tops = () =>
      preview.view
        .locator('.preview-frame:not([hidden])')
        .evaluateAll((all) => all.map((one) => Math.round(one.getBoundingClientRect().bottom)));

    // One row: every frame side by side, their screens on one line.
    await preview.fit('One row, scroll sideways').click();
    await expect.poll(async () => new Set(await tops()).size).toBe(1);

    // One at a time: one frame, with the way to the one before and after.
    await preview.fit('One at a time').click();
    await expect(preview.status).toContainText('1 of 3');
    await expect(preview.frame('Phone 320')).toBeVisible();
    await expect(preview.frame('Tablet 768')).toBeHidden();
    await preview.status.getByRole('button', { name: 'The frame after' }).click();
    await expect(preview.frame('Tablet 768')).toBeVisible();
    await expect(preview.frame('Phone 320')).toBeHidden();
    // A page stays loaded while it is not shown.
    const served = await preview.servedIn('Phone 320');
    // A chip of the bar shows its frame.
    await preview.bar.getByRole('button', { name: 'Show iPad Air' }).click();
    await expect(preview.device('iPad Air', 'simulator')).toBeVisible();
    await expect(preview.status).toContainText('3 of 3');

    // All on screen again: every frame, nothing to scroll; "See it big" in a frame's own buttons shows it alone.
    await preview.fit('All on screen').click();
    await expect(preview.view.locator('.preview-frame:not([hidden])')).toHaveCount(3);
    await (await preview.menuOf('Tablet 768')).getByRole('button', { name: 'See it big' }).click();
    await expect(preview.fit('One at a time')).toHaveAttribute('aria-pressed', 'true');
    await expect(preview.status).toContainText('2 of 3');
    await expect(preview.frame('Tablet 768')).toBeVisible();
    await preview.fit('All on screen').click();
    await expect(preview.view.locator('.preview-frame:not([hidden])')).toHaveCount(3);
    expect(await preview.servedIn('Phone 320')).toBe(served);
    await expect(preview.status.getByText(/^Shown at \d+%$/)).toBeVisible();
  });

  test('DV-07 a device is turned from its buttons, and a simulator that folds is folded there', async ({
    app,
    core,
    project,
  }) => {
    const DUO = 'DDDD-DUO';
    setSimulators(core.toolsDir, [
      { udid: PAD, name: 'iPad Air', running: true },
      { udid: DUO, name: 'iPhone Duo', running: true, folds: 180 },
    ]);
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    const preview = await openPreview(app, (await project()).dir, shop.address);
    await preview.addDevices('iPad Air', 'iPhone Duo', 'Pixel 9 API 35');
    await expect(preview.device('Pixel 9 API 35', 'emulator').getByRole('img')).toBeVisible();

    // An emulator turns by its own console; a simulator by idb, a quarter at a time.
    await (await preview.menuOf('Pixel 9 API 35')).getByRole('button', { name: 'Rotate' }).click();
    await expect.poll(() => core.calls('adb')).toContain('-s emulator-5554 emu rotate');
    await preview.page.keyboard.press('Escape');
    await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();
    const pad = await preview.menuOf('iPad Air');
    await pad.getByRole('button', { name: 'Rotate' }).click();
    await expect.poll(() => core.calls('idb')).toContain(`rotation --udid ${PAD} LANDSCAPE_LEFT`);
    // The iPad does not fold: no fold is offered for it.
    await expect(pad.getByRole('group', { name: 'How far iPad Air is open' })).toHaveCount(0);
    await preview.page.keyboard.press('Escape');

    // The Duo folds: how far it is open is read, and set to Device Hub's own places.
    await expect(preview.device('iPhone Duo', 'simulator').getByRole('img')).toBeVisible();
    const fold = (await preview.menuOf('iPhone Duo')).getByRole('group', { name: 'How far iPhone Duo is open' });
    await expect(fold.getByRole('button', { name: 'Open', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await fold.getByRole('button', { name: 'Half open' }).click();
    await expect.poll(() => core.calls('idb')).toContain(`hinge --udid ${DUO} 130`);
    await expect(fold.getByRole('button', { name: 'Half open' })).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('The Mirror on simulators and emulators', () => {
  test.use({ freshCore: true });
  let shop: TestApp;
  test.beforeEach(async () => {
    shop = await startPage();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => shop.server.close(resolve));
  });

  const PHONE = 'AAAA-1111';
  const WATCH = 'WWWW-3333';

  test('DV-09 the app on a simulator and an emulator follows the Mirror through the preview, and leads it from the device itself', async ({
    app,
    core,
    project,
  }) => {
    const settings = await startMirrorPage();
    const browsers: Page[] = [];
    try {
      setSimulators(core.toolsDir, [{ udid: PHONE, name: 'iPhone 17 Pro', running: true }]);
      setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
      const preview = await openPreview(app, (await project()).dir, shop.address);
      await preview.show(`${settings.address}/settings/security`);
      await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Security settings' })).toBeVisible();
      await preview.addDevices('iPhone 17 Pro', 'Pixel 9 API 35');
      const iphone = preview.device('iPhone 17 Pro', 'simulator');
      const android = preview.device('Pixel 9 API 35', 'emulator');
      await expect(iphone.getByRole('img', { name: 'The screen of iPhone 17 Pro' })).toBeVisible();
      await expect(android.getByRole('img', { name: 'The screen of Pixel 9 API 35' })).toBeVisible();

      // Each device opened the app through a relay of its own, and the emulator was given a way to its port.
      // The stand-ins only note the address: a page of the test's browser, as narrow as a phone, stands in
      // for Safari on the simulator and for Chrome on the emulator.
      const onPhone = standInNote(core.toolsDir, 'xcrun', `${PHONE}.url`);
      expect(onPhone).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/settings\/security$/);
      const onPixel = standInNote(core.toolsDir, 'adb', 'emulator-5554.url').slice(1, -1);
      expect(onPixel).toMatch(/^http:\/\/localhost:\d+\/settings\/security$/);
      const port = new URL(onPixel).port;
      expect(core.calls('adb')).toContain(`-s emulator-5554 reverse tcp:${port} tcp:${port}`);
      const browse = async (url: string) => {
        const page = await app.page.context().newPage();
        browsers.push(page);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(url);
        await expect(page.getByRole('heading', { name: 'Security settings' })).toBeVisible();
        return page;
      };
      const safari = await browse(onPhone);
      const chrome = await browse(onPixel);
      const did = (page: Page) => page.locator('#did');

      await preview.bar.getByRole('button', { name: 'Mirror', exact: true }).click();
      const mirror = preview.view.getByRole('region', { name: 'Mirror' });
      const said = mirror.getByRole('status');
      await expect(mirror).toContainText('Phone 320 leads');
      await expect(iphone.getByRole('checkbox', { name: 'iPhone 17 Pro follows' })).toBeChecked();
      await expect(android.getByRole('checkbox', { name: 'Pixel 9 API 35 follows' })).toBeChecked();
      await expect(preview.status).toContainText('Phone 320 leads · 3 follow');

      // A click in the frame of 320 is done in Safari on the simulator and in Chrome on the emulator, to the same element.
      const phone = preview.pageIn('Phone 320');
      await phone.locator('section', { hasText: 'Password policy' }).getByRole('button', { name: 'Edit' }).click();
      await expect(did(safari)).toHaveText('edit Password policy');
      await expect(did(chrome)).toHaveText('edit Password policy');
      await expect(said).toContainText('Clicked Edit on Password policy · repeated on 3 of 3');
      // What is typed is set in the field whole.
      await phone.getByRole('spinbutton', { name: 'Minimum length' }).fill('16');
      await expect(safari.getByRole('spinbutton', { name: 'Minimum length' })).toHaveValue('16');
      await expect(chrome.getByRole('spinbutton', { name: 'Minimum length' })).toHaveValue('16');

      // The simulator leads: what is done on it, here in its browser as in the Simulator's own window,
      // is done in the frames and on the emulator.
      await iphone.getByRole('button', { name: 'Lead from iPhone 17 Pro' }).click();
      await expect(mirror).toContainText('iPhone 17 Pro leads');
      await expect(iphone).toContainText('Leads');
      await safari.locator('section', { hasText: 'Session length' }).getByRole('button', { name: 'Edit' }).click();
      await expect(did(chrome)).toContainText('edit Session length');
      await expect(phone.locator('#did')).toContainText('edit Session length');
      await expect(preview.pageIn('Tablet 768').locator('#did')).toContainText('edit Session length');
      await expect(said).toContainText('Clicked Edit on Session length · repeated on 3 of 3');

      // What a device does not have, it looks for a while, then says so, and is out of step: it follows
      // no more, rather than guess, until Follows is ticked again.
      await preview.openWidths();
      await preview.chip(1200).check();
      await preview.picker.getByRole('button', { name: 'Done' }).click();
      const wide = preview.pageIn('Desktop 1200');
      await expect(wide.getByRole('heading', { name: 'Security settings' })).toBeVisible();
      await preview.frame('Desktop 1200').getByRole('button', { name: 'Lead from Desktop 1200' }).click();
      await wide.getByRole('button', { name: 'Export sign-ins' }).click();
      await expect(said).toContainText('iPhone 17 Pro: no such button', { timeout: 15_000 });
      await expect(said).toContainText('Pixel 9 API 35: no such button');
      await expect(iphone).toContainText('Out of step: no such button');
      await expect(iphone.getByRole('checkbox', { name: 'iPhone 17 Pro follows' })).not.toBeChecked();
      await expect(android).toContainText('Out of step: no such button');
      await expect(preview.status).toContainText('Desktop 1200 leads · 2 follow · 2 do not');
      // The next step is not asked of a device out of step.
      await wide.locator('section', { hasText: 'Two-factor sign-in' }).getByRole('button', { name: 'Edit' }).click();
      await expect(said).toContainText('Clicked Edit on Two-factor sign-in · repeated on 2 of 2');
      await expect(did(safari)).not.toContainText('Two-factor');
      // Ticked again, it follows again: another page of the app is reached there too.
      await iphone.getByRole('checkbox', { name: 'iPhone 17 Pro follows' }).check();
      await expect(iphone).not.toContainText('Out of step');
      await wide.getByRole('link', { name: 'Members' }).click();
      await expect.poll(() => safari.evaluate(() => location.pathname)).toBe('/settings/members');
      await expect(said).toContainText('Went to /settings/members · repeated on 3 of 3');
      await expect.poll(() => chrome.evaluate(() => location.pathname)).toBe('/settings/security');

      await mirror.getByRole('button', { name: 'Stop' }).click();
      await expect(iphone.getByRole('checkbox', { name: 'iPhone 17 Pro follows' })).toHaveCount(0);
    } finally {
      for (const page of browsers) await page.close();
      await new Promise((resolve) => settings.server.close(resolve));
    }
  });

  test('DV-10 in an app of its own a tap on the picture of the iPhone is found on the Pixel by its id, text is set whole, and what is not there puts a device out of step', async ({
    app,
    core,
    project,
  }) => {
    setSimulators(core.toolsDir, [{ udid: PHONE, name: 'iPhone 17 Pro', running: true }]);
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    writeBuiltApp(folder, 'build/Build/Products/Debug-iphonesimulator/Shop.app', 'com.example.shop');
    writeBuiltApk(folder, 'android/app/build/outputs/apk/debug/app-debug.apk', 'com.example.shop');
    // One screen of the same app on each, laid out its own way: the ids are what the app gave its elements
    // (testID), in points on the simulator and in pixels on the emulator. The gift card is only on the iPhone.
    setSimulatorApp(core.toolsDir, PHONE, [
      { id: 'email', label: 'Email', type: 'TextField', box: [0, 0, 20, 10] },
      { id: 'pay', label: 'Pay now', type: 'Button', box: [0, 20, 20, 10] },
      { id: 'gift', label: 'Gift card', type: 'Button', box: [0, 32, 20, 8] },
    ]);
    setEmulatorApp(core.toolsDir, 'emulator-5554', [
      { id: 'email', label: 'Email', type: 'android.widget.EditText', box: [0, 0, 54, 30] },
      { id: 'com.example.shop:id/pay', label: '', type: 'android.widget.Button', box: [0, 60, 54, 30] },
    ]);
    await app.showView('Preview');
    const preview = new Preview(app);
    await preview.addDevices('iPhone 17 Pro', 'Pixel 9 API 35');
    const iphone = preview.device('iPhone 17 Pro', 'simulator');
    const android = preview.device('Pixel 9 API 35', 'emulator');
    for (const [name, device] of [
      ['iPhone 17 Pro', iphone],
      ['Pixel 9 API 35', android],
    ] as const) {
      await (
        await preview.menuOf(name)
      )
        .getByRole('group', { name: `What ${name} shows` })
        .getByRole('button', { name: 'Built app' })
        .click();
      await preview.page.keyboard.press('Escape');
      await device.getByRole('button', { name: `Install on ${name}` }).click();
      await expect(device.getByRole('img', { name: `The screen of ${name}` })).toBeVisible();
    }
    const idb = () => core.calls('idb');
    const adb = () => core.calls('adb');

    // No page is on show: a device leads, and the other app follows.
    await preview.bar.getByRole('button', { name: 'Mirror', exact: true }).click();
    const mirror = preview.view.getByRole('region', { name: 'Mirror' });
    const said = mirror.getByRole('status');
    await expect(mirror).toContainText('iPhone 17 Pro leads');
    await expect(iphone).toContainText('Taps and text on its picture here repeat; swipes and buttons do not.');
    await expect(android.getByRole('checkbox', { name: 'Pixel 9 API 35 follows' })).toBeChecked();

    // A tap on the picture of the iPhone: the iPhone says what is there before it is tapped, and the Pixel
    // taps the same element where it stands on its own screen, never the same place.
    // Where a pixel of the picture is, from the picture's own corner: the frames are small, and the strip of
    // the Mirror above them grows and shrinks as it speaks, so a place on the page would move under the mouse.
    // The corner is measured with the picture, and both again when the frame moved before the press.
    const tapOn = async (device: Locator, x: number, y: number) => {
      const screen = device.getByRole('img');
      await expect(async () => {
        const box = await drawnBox(screen);
        const at = pixel(box, x, y);
        await screen.click({ position: { x: at.x - box.corner.x, y: at.y - box.corner.y }, timeout: 1000 });
      }).toPass();
    };
    await tapOn(iphone, 30, 75);
    await expect.poll(idb).toContain(`ui describe-point --udid ${PHONE} --json 10 25`);
    await expect.poll(idb).toContain(`ui tap --udid ${PHONE} 10 25`);
    await expect.poll(adb).toContain('-s emulator-5554 exec-out uiautomator dump /dev/tty');
    await expect.poll(adb).toContain('-s emulator-5554 shell input tap 27 75');
    await expect(said).toContainText('Tapped Pay now · repeated on 1 of 1');

    // A tap on a field, then text typed on the iPhone: the Pixel taps the same field and gets the text in one go.
    await tapOn(iphone, 30, 15);
    await expect.poll(adb).toContain('-s emulator-5554 shell input tap 27 15');
    const keys = (await preview.menuOf('iPhone 17 Pro')).getByRole('group', { name: 'The buttons of iPhone 17 Pro' });
    await keys.getByRole('textbox', { name: 'Type on iPhone 17 Pro' }).fill('shop at 5');
    await keys.getByRole('button', { name: 'Type', exact: true }).click();
    await preview.page.keyboard.press('Escape');
    await expect.poll(adb).toContain("-s emulator-5554 shell input text 'shop%sat%s5'");
    await expect(said).toContainText('Set text in Email · repeated on 1 of 1');
    await expect(said).not.toContainText('shop at 5');

    // The gift card is not on the Pixel: it looks for it a while, says so, and is out of step.
    await tapOn(iphone, 30, 105);
    await expect.poll(idb).toContain(`ui describe-point --udid ${PHONE} --json 10 35`);
    await expect(said).toContainText('Tapped Gift card', { timeout: 15_000 });
    await expect(said).toContainText('Pixel 9 API 35: no such button', { timeout: 15_000 });
    await expect(android).toContainText('Out of step: no such button');
    await expect(android).toContainText('Bring it to the same screen by hand, then tick Follows.');
    await expect(mirror.getByRole('list', { name: 'Devices that do not follow' })).toContainText(
      'Pixel 9 API 35 is out of step: no such button.',
    );
    await expect(android.getByRole('checkbox', { name: 'Pixel 9 API 35 follows' })).not.toBeChecked();
    // A device that leads, one out of step and the Mirror's line pass the accessibility rules.
    const read = await new AxeBuilder({ page: app.page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .include('section.preview')
      .analyze();
    expect(read.violations.flatMap((rule) => rule.nodes.map((node) => `${rule.id}: ${node.target.join(' ')}`))).toEqual(
      [],
    );
    // Out of step, it is asked nothing more.
    const tapsBefore = adb().filter((call) => call.includes('shell input tap')).length;
    await tapOn(iphone, 30, 75);
    await expect(said).toContainText('Tapped Pay now · no frame follows');
    expect(adb().filter((call) => call.includes('shell input tap')).length).toBe(tapsBefore);

    // Back in step, the Pixel leads: the iPhone waits for the element by its id and taps it.
    await android.getByRole('checkbox', { name: 'Pixel 9 API 35 follows' }).check();
    await android.getByRole('button', { name: 'Lead from Pixel 9 API 35' }).click();
    await expect(mirror).toContainText('Pixel 9 API 35 leads');
    await tapOn(android, 27, 75);
    await expect.poll(adb).toContain('-s emulator-5554 shell input tap 27 75');
    await expect.poll(idb).toContain(`ui wait --udid ${PHONE} --match-key AXUniqueId --timeout 5 -- pay`);
    await expect.poll(idb).toContain(`ui tap --udid ${PHONE} --match-key AXUniqueId -- pay`);
    await expect(said).toContainText('Tapped pay · repeated on 1 of 1');
  });

  test('DV-11 a watch stays out of the Mirror with its reason, and an app on a simulator says what it needs without idb', async ({
    app,
    core,
    project,
  }) => {
    rmSync(path.join(core.toolsDir, 'idb'));
    setSimulators(core.toolsDir, [
      { udid: PHONE, name: 'iPhone 17 Pro', running: true },
      { udid: WATCH, name: 'Apple Watch Series 11 (46mm)', running: true, runtime: 'watchOS-12-0' },
    ]);
    setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    writeBuiltApp(folder, 'build/Build/Products/Debug-iphonesimulator/Shop.app', 'com.example.shop');
    writeBuiltApk(folder, 'android/app/build/outputs/apk/debug/app-debug.apk', 'com.example.shop');
    await app.showView('Preview');
    const preview = new Preview(app);
    await preview.addDevices('iPhone 17 Pro', 'Apple Watch Series 11 (46mm)', 'Pixel 9 API 35');
    const iphone = preview.device('iPhone 17 Pro', 'simulator');
    const watch = preview.device('Apple Watch Series 11 (46mm)', 'simulator');
    const android = preview.device('Pixel 9 API 35', 'emulator');
    await expect(watch.getByRole('img', { name: 'The screen of Apple Watch Series 11 (46mm)' })).toBeVisible();
    for (const [name, device] of [
      ['iPhone 17 Pro', iphone],
      ['Pixel 9 API 35', android],
    ] as const) {
      await (
        await preview.menuOf(name)
      )
        .getByRole('group', { name: `What ${name} shows` })
        .getByRole('button', { name: 'Built app' })
        .click();
      await preview.page.keyboard.press('Escape');
      await device.getByRole('button', { name: `Install on ${name}` }).click();
      await expect(device.getByRole('img', { name: `The screen of ${name}` })).toBeVisible();
    }

    await preview.bar.getByRole('button', { name: 'Mirror', exact: true }).click();
    const mirror = preview.view.getByRole('region', { name: 'Mirror' });
    // An emulator needs nothing more than adb: it leads. The others say on their frame why they do not take part.
    await expect(mirror).toContainText('Pixel 9 API 35 leads');
    await expect(watch).toContainText('Not in the Mirror');
    await expect(watch).toContainText(
      'A watch has no Safari, and idb does not reach a watch: the Mirror leaves it out.',
    );
    await expect(watch.getByRole('checkbox')).toHaveCount(0);
    await expect(iphone).toContainText('Not in the Mirror');
    await expect(iphone).toContainText(
      'Repeating in an app on a simulator needs idb on this Mac: brew install facebook/fb/idb-companion, then pipx install fb-idb.',
    );
    await expect(preview.status).toContainText('Pixel 9 API 35 leads · 0 follow · 2 do not');
    // A frame is too narrow to say why whole: the Mirror's strip says it of each.
    const apart = mirror.getByRole('list', { name: 'Devices that do not follow' }).getByRole('listitem');
    await expect(apart).toHaveText([
      /^iPhone 17 Pro is not in the Mirror: Repeating in an app on a simulator needs idb/,
      /^Apple Watch Series 11 \(46mm\) is not in the Mirror: A watch has no Safari/,
    ]);
  });
});

test.describe('All devices on one screen, read by the accessibility rules', () => {
  test.use({ freshCore: true });
  // Both themes are read: the same markup in other colours is another answer to "can this be read?".
  for (const theme of ['dark', 'light'] as const) {
    test(`DV-08 the Devices bar, Add devices, a frame's buttons, the order and the Mirror pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      core,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const shop = await startPage();
      try {
        setSimulators(core.toolsDir, [
          { udid: 'BBBB-2222', name: 'iPad Air', running: true },
          { udid: 'AAAA-1111', name: 'iPhone 17 Pro' },
        ]);
        setEmulators(core.toolsDir, [{ serial: 'emulator-5554', name: 'Pixel_9_API_35' }]);
        const preview = await openPreview(app, (await project()).dir, shop.address);
        /** What axe finds wrong in what the Preview draws around the pages; the pages are the app's own. */
        const problems = async () => {
          const found = await new AxeBuilder({ page: app.page })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
            .include('section.preview')
            .exclude('iframe')
            .analyze();
          return found.violations.flatMap((rule) =>
            rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
          );
        };
        await preview.openPicker();
        await expect(preview.devices('iOS 27.0').getByRole('listitem')).toHaveCount(2);
        expect.soft(await problems(), 'Add devices').toEqual([]);
        await preview.pick('iPad Air').check();
        await preview.pick('iPhone 17 Pro').check();
        await preview.pick('Pixel 9 API 35').check();
        await preview.picker.getByRole('button', { name: 'Done' }).click();
        await expect(preview.device('iPad Air', 'simulator').getByRole('img')).toBeVisible();
        expect.soft(await problems(), 'Frames of pages and devices').toEqual([]);
        await preview.menuOf('iPad Air');
        expect.soft(await problems(), "A device's buttons").toEqual([]);
        await app.page.keyboard.press('Escape');
        await preview.bar.getByRole('button', { name: 'Order', exact: true }).click();
        await preview.view
          .getByRole('complementary', { name: 'Order on screen' })
          .getByRole('button', { name: 'Hide iPad Air' })
          .click();
        expect.soft(await problems(), 'The order, with a hidden frame').toEqual([]);
        await preview.bar.getByRole('button', { name: 'Sets' }).click();
        expect.soft(await problems(), 'Sets').toEqual([]);
        await preview.view.getByRole('button', { name: 'Close the sets' }).click();
        await preview.bar.getByRole('button', { name: 'Mirror', exact: true }).click();
        await expect(preview.view.getByRole('region', { name: 'Mirror' })).toBeVisible();
        expect.soft(await problems(), 'The Mirror').toEqual([]);
      } finally {
        await new Promise((resolve) => shop.server.close(resolve));
      }
    });
  }
});

test.describe('Where the branch is deployed', () => {
  let shop: TestApp;
  test.beforeEach(async () => {
    shop = await startPage();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => shop.server.close(resolve));
  });

  test('PV-41 the previews the host knows of stand at the head of Preview, each a link; a branch that is deployed nowhere has no such row', async ({
    app,
    project,
  }) => {
    const hosted = await project({ remote: 'github' });
    hosted.setDeploys([
      { id: 14, environment: 'Preview', state: 'success', url: 'https://shop-git-fix.example.app' },
      { id: 13, environment: 'storybook', state: 'in_progress', url: '' },
      // Replaced by something newer: no place any more.
      { id: 12, environment: 'old', state: 'inactive', url: 'https://old.example.app' },
    ]);
    const preview = await openPreview(app, hosted.dir, shop.address);
    const row = preview.view.getByRole('region', { name: 'Where this branch is deployed' });
    const places = row.getByRole('listitem');
    await expect(places).toHaveCount(2);
    // A place with an address is a link that opens outside the editor; one that is still being deployed has none yet.
    const link = places.nth(0).getByRole('link', { name: 'Preview' });
    await expect(link).toHaveAttribute('href', 'https://shop-git-fix.example.app');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(places.nth(0)).toContainText('ready');
    await expect(places.nth(0)).toContainText('01234567');
    await expect(places.nth(1)).toContainText('storybook');
    await expect(places.nth(1)).toContainText('being deployed');
    await expect(places.nth(1).getByRole('link')).toHaveCount(0);
    // What runs on this computer is shown as before, under that row.
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // "Look again" reads the host anew.
    hosted.setDeploys([{ id: 15, environment: 'Preview', state: 'failure', url: '' }]);
    await row.getByRole('button', { name: 'Look again' }).click();
    await expect(places).toHaveCount(1);
    await expect(places.nth(0)).toContainText('failed');

    // A project that is on no host, and one whose branch is deployed nowhere: no row at all.
    const local = await openPreview(app, (await project()).dir, shop.address);
    await expect(local.pageIn('Phone 320').getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(local.view.getByRole('region', { name: 'Where this branch is deployed' })).toHaveCount(0);
  });

  test('PV-48 the kinds a project has nothing for are listed behind "More", each says what it waits for, and comes when that is there', async ({
    app,
    project,
  }) => {
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    await app.showView('Preview');
    const kinds = app.page.getByRole('group', { name: 'What to preview on' });
    const names = () => kinds.getByRole('button').allInnerTexts();
    const menu = app.page.getByRole('menu', { name: 'Kinds of preview this project has nothing for yet' });
    const more = kinds.getByRole('button', { name: 'More' });

    // The project has a compose file, so Infra is among the kinds. What it has nothing for is behind "More".
    await expect.poll(names).toEqual(['App', 'API', 'Database', 'Jobs', 'Infra', 'More']);
    await more.click();
    await expect(menu.getByRole('menuitem')).toHaveText(['Metrics', 'Package', 'Perf', 'Emails']);

    // Picked, a kind stands among the kinds, and where its content would be it says what it shows
    // and what the project must have for it.
    await menu.getByRole('menuitem', { name: 'Emails', exact: true }).click();
    await expect(kinds.getByRole('button', { name: 'Emails' })).toHaveAttribute('aria-pressed', 'true');
    const emails = app.page.getByRole('region', { name: 'Emails is not there yet' });
    await expect(emails.getByRole('heading', { level: 2 })).toHaveText(
      'Emails has nothing to show for this project yet',
    );
    await expect(emails).toContainText('An MJML file, anywhere in the project.');
    await expect(emails).toContainText('emails/welcome.html');
    // It takes no command, so none is asked for; and the menu lists the others.
    await expect(emails.getByRole('textbox')).toHaveCount(0);
    await more.click();
    await expect(menu.getByRole('menuitem')).toHaveText(['Metrics', 'Package', 'Perf']);
    await app.page.keyboard.press('Escape');

    // The task writes its first template: the kind is there by itself, with the template in it.
    mkdirSync(path.join(folder, 'emails'));
    writeIn(folder, 'emails/welcome.html', '<h1>Welcome</h1>\n');
    await expect(emails).toHaveCount(0);
    await expect(app.page.getByRole('button', { name: /^welcome\.html/ })).toBeVisible();

    // A kind that takes a command of the project's own asks for it right there, and is there once it is named.
    await more.click();
    await menu.getByRole('menuitem', { name: 'Metrics', exact: true }).click();
    const metrics = app.page.getByRole('region', { name: 'Metrics is not there yet' });
    await expect(metrics).toContainText('A table the task adds or changes.');
    const command = metrics.getByRole('textbox', { name: 'The command that writes the numbers' });
    await expect(metrics.getByRole('button', { name: 'Keep' })).toBeDisabled();
    await command.fill('python eval.py');
    await metrics.getByRole('button', { name: 'Keep' }).click();
    await expect(metrics).toHaveCount(0);
    await expect(app.page.getByRole('button', { name: 'Run on the task' })).toBeVisible();

    // Both stay after a reload, and "More" has what is still missing.
    await app.page.reload();
    await expect.poll(names).toEqual(['App', 'API', 'Metrics', 'Database', 'Jobs', 'Infra', 'Emails', 'More']);
    await more.click();
    await expect(menu.getByRole('menuitem')).toHaveText(['Package', 'Perf']);
  });
});
