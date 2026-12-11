import type { Locator, Page } from '@playwright/test';
import { DEMO_FILE, DEMO_TEXT, expect, readIn, test, unique, type App } from './support/fixtures';

/** The panes of the code, in the order one reads them. With one pane there is no such group. */
const panes = (app: App) => app.page.getByRole('group', { name: /^Pane \d+ of \d+$/ });
const paneAt = (app: App, n: number, of: number) => app.page.getByRole('group', { name: `Pane ${n} of ${of}` });
const tabsIn = (pane: Locator) => pane.getByRole('group', { name: 'Open files' }).getByRole('tab');
const codeIn = (pane: Locator) => pane.getByRole('textbox', { name: 'Code' });
const lit = (app: App) => app.page.locator('.pane-drop');

/** A point of an element, in shares of its width and height. */
async function pointIn(what: Locator, x: number, y: number) {
  const box = (await what.boundingBox())!;
  return { x: box.x + box.width * x, y: box.y + box.height * y };
}

/** Presses on something (in its middle, or at a share of its height) and carries it to a point of the screen, without letting go. */
async function carry(page: Page, what: Locator, to: { x: number; y: number }, at = 0.5) {
  const from = await pointIn(what, 0.5, at);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 12, from.y + 12, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 8 });
}

const share = async (pane: Locator, whole: Locator) =>
  Math.round(((await pane.boundingBox())!.width / (await whole.boundingBox())!.width) * 100);

test.describe('The code in several panes', () => {
  test.beforeEach(async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile('README.md');
    await app.openFile('package.json');
  });

  test('PN-01 the button at the end of the tabs cuts the code in two: the file is in both, typed in one it is in the other, and undo is one for both', async ({
    app,
  }) => {
    await expect(panes(app)).toHaveCount(0);
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    await expect(panes(app)).toHaveCount(2);
    const [left, right] = [paneAt(app, 1, 2), paneAt(app, 2, 2)];
    await expect(tabsIn(left)).toHaveText(['README.md', 'package.json']);
    await expect(tabsIn(right)).toHaveText(['package.json']);
    await expect(codeIn(left)).toContainText('"name"');
    await expect(codeIn(right)).toContainText('"name"');
    // The new pane is the one the user is in, with the keyboard.
    await expect(right).toHaveClass(/front/);
    await expect(codeIn(right)).toBeFocused();
    // Side by side, each with half of the room.
    const [a, b] = [(await left.boundingBox())!, (await right.boundingBox())!];
    expect(Math.abs(a.width - b.width)).toBeLessThan(3);
    expect(Math.abs(a.y - b.y)).toBeLessThan(1);
    expect(b.x).toBeGreaterThan(a.x + a.width - 2);

    // Typed in one pane, it is in the other at once, and the file is not saved in either.
    await codeIn(right).getByText('"name"').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' ');
    await app.page.waitForTimeout(700);
    await app.page.keyboard.type('twice');
    await expect(codeIn(left)).toContainText('twice');
    await expect(left.getByRole('img', { name: 'not saved' })).toBeVisible();
    await expect(right.getByRole('img', { name: 'not saved' })).toBeVisible();
    await expect(app.notSaved).toBeVisible();

    // Undo in the other pane takes back what was typed in this one, step by step, in both.
    await codeIn(left).getByText('"name"').first().click();
    await expect(left).toHaveClass(/front/);
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(codeIn(right)).not.toContainText('twice');
    await expect(codeIn(left)).not.toContainText('twice');
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(app.notSaved).toBeHidden();
    await app.page.keyboard.press('ControlOrMeta+Shift+z');
    await app.page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(codeIn(right)).toContainText('twice');
    await expect(codeIn(left)).toContainText('twice');

    // Each pane has a caret of its own: typing in the first does not move the second's.
    await codeIn(left).getByText('"private"').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' left');
    await codeIn(right).getByText('twice').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' right');
    await expect(codeIn(left)).toContainText('twice right');
    await expect(codeIn(right)).toContainText('true, left');
    // The caret of the first pane stayed on its own line: the next key goes there.
    await codeIn(left).focus();
    await app.page.keyboard.type('!');
    await expect(codeIn(right)).toContainText('true, left!');
  });

  test('PN-09 with the keys of Linux and Windows a second redo in a row goes on redoing, whatever case the letter comes in', async ({
    app,
  }) => {
    // The page is told it runs on Linux, so the editor binds the keys of Linux: Ctrl+Z, Ctrl+Shift+Z.
    await app.page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' });
    });
    await app.page.reload();
    await expect(app.tab('package.json')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('"name"');
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    const [left, right] = [paneAt(app, 1, 2), paneAt(app, 2, 2)];
    await codeIn(right).getByText('"name"').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' ');
    await app.page.waitForTimeout(700);
    await app.page.keyboard.type('twice');
    await expect(codeIn(left)).toContainText('twice');
    await codeIn(left).getByText('"name"').first().click();
    await app.page.keyboard.press('Control+z');
    await expect(codeIn(right)).not.toContainText('twice');
    await app.page.keyboard.press('Control+z');
    await expect(app.notSaved).toBeHidden();
    // The letter of this key comes as a small z here, as it does with Caps Lock on. The editor
    // looks a letter up without Shift first: the second press used to undo what the first redid.
    await app.page.keyboard.press('Control+Shift+z');
    await expect(app.notSaved).toBeVisible();
    await app.page.keyboard.press('Control+Shift+z');
    await expect(codeIn(right)).toContainText('twice');
    await expect(codeIn(left)).toContainText('twice');
    // With a capital letter, as a keyboard sends it, the same.
    await app.page.keyboard.press('Control+z');
    await expect(codeIn(left)).not.toContainText('twice');
    await app.page.keyboard.press('Control+Shift+Z');
    await expect(codeIn(right)).toContainText('twice');
  });

  test('PN-02 a tab dragged to an edge of the code lights the half it would take and opens there in a pane of its own; dragged onto the tabs of another pane it joins them', async ({
    app,
  }) => {
    const whole = app.page.locator('.panes');
    // Held near the right edge, the right half is lit; near the lower edge, the lower half; in the middle, all of it.
    await carry(app.page, app.tab('package.json'), await pointIn(whole, 0.9, 0.6));
    await expect(lit(app)).toHaveAttribute('data-zone', 'right');
    const room = (await whole.boundingBox())!;
    // What is lit slides to its place: it is measured once it is there.
    await expect.poll(async () => Math.round(((await lit(app).boundingBox())!.width / room.width) * 100)).toBe(50);
    expect((await lit(app).boundingBox())!.x).toBeGreaterThan(room.x + room.width * 0.45);
    const down = await pointIn(whole, 0.5, 0.92);
    await app.page.mouse.move(down.x, down.y, { steps: 4 });
    await expect(lit(app)).toHaveAttribute('data-zone', 'down');
    const middle = await pointIn(whole, 0.5, 0.5);
    await app.page.mouse.move(middle.x, middle.y, { steps: 4 });
    await expect(lit(app)).toHaveAttribute('data-zone', 'middle');
    // Escape gives the drag up: nothing is lit and nothing has moved.
    await app.page.keyboard.press('Escape');
    await expect(lit(app)).toHaveCount(0);
    await app.page.mouse.up();
    await expect(panes(app)).toHaveCount(0);
    await expect(app.page.getByRole('group', { name: 'Open files' }).getByRole('tab')).toHaveText([
      'README.md',
      'package.json',
    ]);

    // Dropped at the right edge: a pane of its own, and the tab has left the first.
    await carry(app.page, app.tab('package.json'), await pointIn(whole, 0.9, 0.6));
    await app.page.mouse.up();
    await expect(lit(app)).toHaveCount(0);
    await expect(panes(app)).toHaveCount(2);
    await expect(tabsIn(paneAt(app, 1, 2))).toHaveText(['README.md']);
    await expect(tabsIn(paneAt(app, 2, 2))).toHaveText(['package.json']);
    await expect(codeIn(paneAt(app, 1, 2))).toContainText('# Shop');
    await expect(codeIn(paneAt(app, 2, 2))).toContainText('"name"');
    await expect(paneAt(app, 2, 2)).toHaveClass(/front/);

    // A third file, from the tree, opens in the pane the user is in.
    await app.openFile('compose.yaml');
    await expect(tabsIn(paneAt(app, 2, 2))).toHaveText(['package.json', 'compose.yaml']);
    // Once it is read, the line under the code is there and the panes have the room they keep.
    await expect(codeIn(paneAt(app, 2, 2))).toContainText('services');
    // Its tab dragged under the first pane: three panes, the first cut in two, one over the other.
    await carry(app.page, app.tab('compose.yaml'), await pointIn(paneAt(app, 1, 2), 0.5, 0.92));
    await expect(lit(app)).toHaveAttribute('data-zone', 'down');
    await app.page.mouse.up();
    await expect(panes(app)).toHaveCount(3);
    await expect(tabsIn(paneAt(app, 2, 3))).toHaveText(['compose.yaml']);
    const [top, under, side] = await Promise.all([1, 2, 3].map(async (n) => (await paneAt(app, n, 3).boundingBox())!));
    expect(Math.abs(top!.x - under!.x)).toBeLessThan(1);
    expect(under!.y).toBeGreaterThan(top!.y + top!.height - 2);
    expect(Math.abs(side!.height - (top!.height + under!.height))).toBeLessThan(3);

    // Dragged onto the tabs of another pane, a tab joins them; the pane it leaves empty is gone.
    await carry(app.page, app.tab('compose.yaml'), await pointIn(tabsIn(paneAt(app, 1, 3)).first(), 0.5, 0.5));
    await expect(lit(app)).toHaveAttribute('data-zone', 'middle');
    await app.page.mouse.up();
    await expect(panes(app)).toHaveCount(2);
    await expect(tabsIn(paneAt(app, 1, 2))).toHaveText(['README.md', 'compose.yaml']);
    await expect(codeIn(paneAt(app, 1, 2))).toContainText('services');
    // A press on a tab without moving is still only a press.
    await tabsIn(paneAt(app, 1, 2))
      .first()
      .click();
    await expect(codeIn(paneAt(app, 1, 2))).toContainText('# Shop');
  });

  test('PN-03 a file dragged from the tree to an edge of the code opens in a new pane there, and in the middle of a pane among its tabs', async ({
    app,
  }) => {
    const whole = app.page.locator('.panes');
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replace(/[.]/g, '\\.')}`) });
    await carry(app.page, row('compose.yaml'), await pointIn(whole, 0.08, 0.5));
    await expect(lit(app)).toHaveAttribute('data-zone', 'left');
    await app.page.mouse.up();
    await expect(panes(app)).toHaveCount(2);
    await expect(tabsIn(paneAt(app, 1, 2))).toHaveText(['compose.yaml']);
    await expect(codeIn(paneAt(app, 1, 2))).toContainText('services');
    await expect(tabsIn(paneAt(app, 2, 2))).toHaveText(['README.md', 'package.json']);
    // Nothing was moved in the tree, and the file is where it was.
    await expect(row('compose.yaml')).toBeVisible();

    // In the middle of a pane it joins that pane's tabs, also when another pane has it open already.
    await carry(app.page, row('compose.yaml'), await pointIn(paneAt(app, 2, 2), 0.5, 0.5));
    await expect(lit(app)).toHaveAttribute('data-zone', 'middle');
    await app.page.mouse.up();
    await expect(tabsIn(paneAt(app, 2, 2))).toHaveText(['README.md', 'package.json', 'compose.yaml']);
    await expect(codeIn(paneAt(app, 2, 2))).toContainText('services');
    // A folder is not opened: held over the code it lights nothing.
    await carry(app.page, app.files.getByRole('button', { name: 'src', exact: true }), await pointIn(whole, 0.9, 0.5));
    await expect(lit(app)).toHaveCount(0);
    await app.page.mouse.up();
    await expect(panes(app)).toHaveCount(2);
  });

  test('PN-04 the last tab of a pane closes the pane; a tab of a file another pane has open closes without a save', async ({
    app,
  }) => {
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    const [left, right] = [paneAt(app, 1, 2), paneAt(app, 2, 2)];
    await codeIn(right).getByText('"name"').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' ');
    await expect(app.notSaved).toBeVisible();
    // The second tab of the file goes, the pane with it; the file stays open and not saved in the first.
    await right.getByRole('button', { name: 'Close package.json' }).click();
    await expect(panes(app)).toHaveCount(0);
    await expect(app.tab('package.json')).toHaveAttribute('aria-selected', 'true');
    await expect(app.notSaved).toBeVisible();
    // A file opened from the tree while another pane has it: that pane comes to the front, no second tab.
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    await app.files.getByRole('button', { name: /^README\.md/ }).dblclick();
    await expect(left).toHaveClass(/front/);
    await expect(tabsIn(right)).toHaveText(['package.json']);
    await expect(codeIn(left)).toContainText('# Shop');
  });

  test('PN-05 the line between two panes is dragged to give one more room, pressed twice it shares the room evenly, and the arrows move it', async ({
    app,
  }) => {
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    const whole = app.page.locator('.panes');
    const [left, right] = [paneAt(app, 1, 2), paneAt(app, 2, 2)];
    const line = app.page.getByRole('separator', { name: 'Drag to give one pane more room and the other less' });
    await expect(line).toHaveAttribute('aria-orientation', 'vertical');
    expect(await share(left, whole)).toBe(50);
    await carry(app.page, line, await pointIn(whole, 0.7, 0.5));
    await app.page.mouse.up();
    expect(await share(left, whole)).toBe(70);
    expect(await share(right, whole)).toBe(30);
    await expect(line).toHaveAttribute('aria-valuenow', '70');
    // It stops before a pane gets too small to use.
    await carry(app.page, line, await pointIn(whole, 0.99, 0.5));
    await app.page.mouse.up();
    expect(await share(left, whole)).toBe(90);
    await line.dblclick();
    expect(await share(left, whole)).toBe(50);
    await line.focus();
    await app.page.keyboard.press('ArrowLeft');
    await app.page.keyboard.press('ArrowLeft');
    expect(await share(left, whole)).toBe(46);
    await app.page.keyboard.press('ArrowRight');
    expect(await share(left, whole)).toBe(48);
  });

  test('PN-06 the panes come back as they were left: after another page and after the page is loaded again', async ({
    app,
  }) => {
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    await app.tab('package.json').last().click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Split down' }).click();
    await expect(panes(app)).toHaveCount(3);
    // The line that stands upright, between the left pane and the two on the right.
    const line = app.page.locator('.pane-sash.row');
    await carry(app.page, line, await pointIn(app.page.locator('.panes'), 0.3, 0.3), 0.25);
    await app.page.mouse.up();
    // The first pane is the one the user is in, with the first file in front.
    await tabsIn(paneAt(app, 1, 3))
      .first()
      .click();
    await expect(paneAt(app, 1, 3)).toHaveClass(/front/);
    const asLeft = async () => {
      await expect(panes(app)).toHaveCount(3);
      await expect(tabsIn(paneAt(app, 1, 3))).toHaveText(['README.md', 'package.json']);
      await expect(tabsIn(paneAt(app, 2, 3))).toHaveText(['package.json']);
      await expect(tabsIn(paneAt(app, 3, 3))).toHaveText(['package.json']);
      await expect(codeIn(paneAt(app, 1, 3))).toContainText('# Shop');
      await expect(codeIn(paneAt(app, 3, 3))).toContainText('"name"');
      await expect(paneAt(app, 1, 3)).toHaveClass(/front/);
      expect(await share(paneAt(app, 1, 3), app.page.locator('.panes'))).toBe(30);
    };
    await asLeft();
    await app.page.reload();
    await asLeft();
    await app.goHome();
    await app.page.goBack();
    await asLeft();
  });

  test('PN-07 the key cuts the pane the caret is in, and a pane can be cut again: four panes, two over two', async ({
    app,
  }) => {
    await app.editor.click();
    await app.page.keyboard.press('ControlOrMeta+\\');
    await expect(panes(app)).toHaveCount(2);
    await expect(codeIn(paneAt(app, 2, 2))).toBeFocused();
    await app.page.keyboard.press('ControlOrMeta+Alt+\\');
    await expect(panes(app)).toHaveCount(3);
    await codeIn(paneAt(app, 1, 3)).click();
    await app.page.keyboard.press('ControlOrMeta+Alt+\\');
    await expect(panes(app)).toHaveCount(4);
    const boxes = await Promise.all([1, 2, 3, 4].map(async (n) => (await paneAt(app, n, 4).boundingBox())!));
    const [a, b, c, d] = boxes as [(typeof boxes)[0], (typeof boxes)[0], (typeof boxes)[0], (typeof boxes)[0]];
    // Read left to right, top to bottom: the left column first, then the right one.
    expect(Math.abs(a.x - b.x)).toBeLessThan(1);
    expect(Math.abs(c.x - d.x)).toBeLessThan(1);
    expect(c.x).toBeGreaterThan(a.x + a.width - 2);
    expect(b.y).toBeGreaterThan(a.y + a.height - 2);
    expect(d.y).toBeGreaterThan(c.y + c.height - 2);
    for (const n of [1, 2, 3, 4]) await expect(codeIn(paneAt(app, n, 4))).toContainText('"name"');
  });

  test('PN-08 a file saved from one pane is saved for both, and what is on disk is what both show', async ({ app }) => {
    await app.openFile(DEMO_FILE);
    const taskId = (await app.core.request<{ id: string }[]>('tasks.list')).at(-1)!.id;
    const folder = await app.folderOf(taskId);
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    const [left, right] = [paneAt(app, 1, 2), paneAt(app, 2, 2)];
    await codeIn(right).getByText('windowMs').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' // in two panes');
    await expect(codeIn(left)).toContainText('// in two panes');
    await app.page.keyboard.press('ControlOrMeta+s');
    await expect(app.notSaved).toBeHidden();
    await expect(left.getByRole('img', { name: 'not saved' })).toHaveCount(0);
    await expect(right.getByRole('img', { name: 'not saved' })).toHaveCount(0);
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // in two panes'));
  });
});
