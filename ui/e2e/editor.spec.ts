import type { Locator, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Core } from './support/core';
import {
  AGENT_LINE,
  App,
  APP_FILE,
  DEMO_FILE,
  DEMO_TEXT,
  expect,
  readIn,
  test,
  unique,
  writeIn,
  type Project,
} from './support/fixtures';

const YOUR_BADGE = 'Lines you wrote start here';
const AGENT_BADGE = 'Lines the agent wrote start here';
const REVIEW_BANNER = 'Practice agent wrote the highlighted lines. You have not reviewed them yet.';

// The editor hides its gutter from screen readers, so the badges in it are found among the hidden elements.
// One more badge is always there and never seen: the editor measures the gutter's width with it.
const badge = (app: App, name: string) =>
  app.page.getByRole('img', { name, includeHidden: true }).filter({ visible: true });
const yourBadge = (app: App) => badge(app, YOUR_BADGE);
const agentBadge = (app: App) => badge(app, AGENT_BADGE);

test.describe('Files and the editor', () => {
  test('G-01 G-02 G-11 the tree lists folders first and hides .git; a file opens in a tab with its language', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    // A working copy has a `.git` of its own; it is not shown.
    expect(existsSync(path.join(await app.folderOf(taskId), '.git'))).toBe(true);

    const rows = app.files.locator('.tree-row');
    await expect(rows).toHaveText(['src', '.gitignore', 'compose.yaml', 'logo.bin', 'package.json', 'README.md']);
    await app.files.getByRole('button', { name: 'src', exact: true }).click();
    await expect(rows).toHaveText([
      'src',
      'limits',
      'middleware',
      'app.ts',
      '.gitignore',
      'compose.yaml',
      'logo.bin',
      'package.json',
      'README.md',
    ]);
    await expect(app.page.getByRole('heading', { name: 'Pick a file on the left' })).toBeVisible();

    await app.openFile('README.md');
    await expect(app.editor).toContainText('A small shop API for the end-to-end tests.');
    const openFiles = app.page.getByRole('group', { name: 'Open files' });
    await expect(openFiles).toContainText('Markdown');
    await app.openFile(APP_FILE);
    await expect(openFiles).toContainText('TypeScript');
    await expect(openFiles.getByRole('tab')).toHaveText(['README.md', 'app.ts']);
    await expect(app.files.getByRole('button', { name: /^app\.ts/ })).toHaveAttribute('aria-current', 'true');
    // The words of the language are coloured: each stands in an element of its own.
    await expect(app.editor.locator('span', { hasText: /^export$/ }).first()).toBeVisible();
    await expect(app.page.getByText('Line 1, column 1')).toBeVisible();

    // A tab brings its file back.
    await app.tab('README.md').click();
    await expect(app.editor).toContainText('# Shop');
    await expect(openFiles).toContainText('Markdown');

    await app.files.getByRole('button', { name: /^logo\.bin/ }).click();
    await expect(app.page.getByRole('heading', { name: 'This file cannot be shown' })).toBeVisible();
  });

  test('G-03 G-04 H-02 typing marks the line as yours and the file as not saved; the keyboard saves', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await expect(app.saved).toBeVisible();
    await expect(yourBadge(app)).toHaveCount(0);

    await app.typeAtEndOf('windowMs', ' // one minute');
    const views = app.page.getByRole('navigation', { name: 'Views of this task' });
    await expect(yourBadge(app)).toHaveText('You');
    await expect(app.editor.locator('.cm-line-you')).toHaveText('  windowMs: 60 * 1000, // one minute');
    await expect(app.tab('rateLimit.ts').getByRole('img', { name: 'not saved' })).toBeVisible();
    await expect(views.getByRole('link', { name: /^Code/ }).getByTitle('files with unsaved edits')).toHaveText('1');
    await expect(app.notSaved).toBeVisible();
    await expect(app.page.getByText('Line 2, column 37')).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);

    await app.saveWithKeyboard();
    await expect(app.tab('rateLimit.ts').getByRole('img', { name: 'not saved' })).toBeHidden();
    await expect(views.getByRole('link', { name: /^Code/ }).getByTitle('files with unsaved edits')).toBeHidden();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // one minute'));
    // The line stays marked as yours, in the editor and in the tree, and the conversation notes the edit.
    await expect(yourBadge(app)).toBeVisible();
    await expect(
      app.files.getByRole('button', { name: /^rateLimit\.ts/ }).getByRole('img', { name: 'Changed by you' }),
    ).toBeVisible();
    await expect(app.activities.filter({ hasText: 'edited' })).toContainText(DEMO_FILE);
  });

  test('G-05 closing a tab saves what was typed', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // kept on close');
    await expect(app.notSaved).toBeVisible();

    await app.page.getByRole('button', { name: 'Close rateLimit.ts' }).click();
    await expect(app.tab('rateLimit.ts')).toBeHidden();
    await expect(app.page.getByRole('heading', { name: 'Pick a file on the left' })).toBeVisible();
    await expect.poll(() => readIn(folder, DEMO_FILE)).toContain('1000, // kept on close');
  });

  test('G-06 leaving the task writes no file: what was typed is there again, not saved, and is undone step by step', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    /** The files the core keeps an unsaved copy of. */
    const copies = async () =>
      (await app.core.request<{ files: { path: string }[] }>('unsaved.read', { taskId })).files.map(
        (file) => file.path,
      );
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // first');
    // Two steps for undo: a pause between them makes them two.
    await app.page.waitForTimeout(700);
    await app.page.keyboard.type(' second');
    await expect(app.notSaved).toBeVisible();
    await expect.poll(copies).toEqual([DEMO_FILE]);

    // Home and back: the file on disk is as it was, and the editor has what was typed, not saved.
    await app.goHome();
    await app.page.waitForTimeout(500);
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    await app.openTask(taskId);
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('1000, // first second');
    await expect(app.notSaved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);

    // Undo goes back through what was typed before the task was left, one step at a time.
    await app.editor.getByText('// first second').click();
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(app.editor).toContainText('1000, // first');
    await expect(app.editor).not.toContainText('second');
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(app.editor).not.toContainText('// first');
    // The text is what is saved again: nothing is unsaved, and the copy is gone.
    await expect(app.notSaved).toBeHidden();
    await expect.poll(copies).toEqual([]);
    // And forward again.
    await app.page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(app.editor).toContainText('1000, // first');
    await expect(app.notSaved).toBeVisible();
    await expect.poll(copies).toEqual([DEMO_FILE]);

    // A page that is loaded anew, as after a crash, has the text and its steps too.
    await app.page.reload();
    await expect(app.editor).toContainText('1000, // first');
    await expect(app.notSaved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    await app.editor.getByText('// first').click();
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(app.editor).not.toContainText('// first');
    await expect(app.notSaved).toBeHidden();
    await app.page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(app.editor).toContainText('1000, // first');

    // Saved by the user, it is in the file, and the copy has ended.
    await app.page.keyboard.press('ControlOrMeta+s');
    await expect(app.notSaved).toBeHidden();
    await expect.poll(() => readIn(folder, DEMO_FILE)).toContain('1000, // first');
    await expect.poll(copies).toEqual([]);
  });

  test('G-07 the same files are open after the page is loaded again', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile('README.md');
    await app.openFile(DEMO_FILE);
    await app.openFile(APP_FILE);
    await app.tab('rateLimit.ts').click();
    await expect(app.editor).toContainText('windowMs');

    await app.page.reload();
    const tabs = app.page.getByRole('group', { name: 'Open files' }).getByRole('tab');
    await expect(tabs).toHaveText(['README.md', 'rateLimit.ts', 'app.ts']);
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('windowMs');
  });

  test('G-08 a file that changes on disk is shown anew when it has no edits here', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await expect(app.editor).toContainText('limit: 5,');

    writeIn(folder, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 50,'));
    await app.comeBackToWindow();
    await expect(app.editor).toContainText('limit: 50,');
    await expect(app.saved).toBeVisible();
    await expect(app.page.getByRole('alert')).toBeHidden();
  });

  test('G-09 a file that changes on disk under unsaved edits asks whose version to keep: the one on disk', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    const outside = DEMO_TEXT.replace('limit: 5,', 'limit: 50,');
    writeIn(folder, DEMO_FILE, outside);
    await app.comeBackToWindow();

    const banner = app.page.getByRole('alert').filter({ hasText: 'changed on disk' });
    await expect(banner).toContainText('rateLimit.ts changed on disk while you were editing it.');
    await expect(app.editor).toContainText('1000, // mine');
    await expect(app.editor).toContainText('limit: 5,');

    await banner.getByRole('button', { name: 'Load the version on disk' }).click();
    await expect(banner).toBeHidden();
    await expect(app.editor).toContainText('limit: 50,');
    await expect(app.editor).not.toContainText('// mine');
    await expect(app.saved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(outside);
  });

  test('G-09 a save over a file that changed on disk is refused until "Keep mine" is pressed', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    const outside = DEMO_TEXT.replace('limit: 5,', 'limit: 50,');
    writeIn(folder, DEMO_FILE, outside);

    // The save is refused: the other program's text stays on disk, and the question is asked.
    await app.page.keyboard.press('ControlOrMeta+s');
    const banner = app.page.getByRole('alert').filter({ hasText: 'changed on disk' });
    await expect(banner).toBeVisible();
    await expect(app.notSaved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(outside);

    await banner.getByRole('button', { name: 'Keep mine' }).click();
    await expect(banner).toBeHidden();
    // The button took the keyboard away from the code; a click gives it back.
    await app.editor.getByText('loginLimiter').click();
    await app.saveWithKeyboard();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // mine'));
  });

  test('G-12 the search key of the editor opens a search inside the file', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(DEMO_FILE);
    await app.editor.getByText('loginLimiter').click();
    await app.page.keyboard.press('ControlOrMeta+f');

    const find = app.page.getByRole('textbox', { name: 'Find' });
    await expect(find).toBeFocused();
    await find.pressSequentially('limit:');
    await find.press('Enter');
    await expect(app.page.getByText(/^Line 3, column \d+$/)).toBeVisible();
    await expect(app.editor.locator('.cm-searchMatch')).toHaveText('limit:');
    await find.press('Escape');
    await expect(find).toBeHidden();
  });
});

// ----- what the tests below look at -----

type Colour = [number, number, number];

/** The colour of one point of the page as it is drawn on screen, read off a picture of it. */
async function colourAt(page: Page, x: number, y: number): Promise<Colour> {
  const shot = await page.screenshot({ clip: { x: Math.round(x), y: Math.round(y), width: 2, height: 2 } });
  return page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0));
    const picture = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = picture.width;
    canvas.height = picture.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(picture, 0, 0);
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
    return [red, green, blue] as [number, number, number];
  }, shot.toString('base64'));
}

/** How far apart two colours are for the eye: the contrast ratio of the accessibility guidelines, 1 for the same colour. */
function contrast(one: Colour, other: Colour): number {
  const light = (colour: Colour) => {
    const [red, green, blue] = colour.map((part) => {
      const share = part / 255;
      return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
    }) as Colour;
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [dark, bright] = [light(one), light(other)].sort((a, b) => a - b) as [number, number];
  return (bright + 0.05) / (dark + 0.05);
}

/** A line of the code, by its number from 1. */
const codeLine = (app: App, number: number) => app.editor.locator('.cm-line').nth(number - 1);
/** What a line of the code holds, with every space of it. */
const textOf = (app: App, number: number) => codeLine(app, number).evaluate((line) => line.textContent);
const completions = (app: App) => app.page.locator('.cm-tooltip-autocomplete').getByRole('option');
const folded = (app: App) => app.editor.getByRole('button', { name: /lines? folded/ });
/** The arrows next to lines that fold. One more is always there and never seen: the editor measures the column with it. */
const foldArrows = (app: App, kind = '') => app.page.locator(`.editor .cm-fold-mark${kind}`).filter({ visible: true });
/** What the status line says about the indentation of the file on screen. */
const indentation = (app: App) => app.page.locator('.statusline .indent-state');

/** A point in the empty part of a line, far to the right of its text. */
async function emptyPartOf(app: App, number: number): Promise<{ x: number; y: number }> {
  const box = (await codeLine(app, number).boundingBox())!;
  return { x: box.x + box.width - 80, y: box.y + box.height / 2 };
}

/** Presses the arrow that folds the line with this number, in the column next to the code. */
async function pressFoldArrow(app: App, number: number) {
  const line = (await codeLine(app, number).boundingBox())!;
  const column = (await app.page.locator('.editor .cm-foldGutter').boundingBox())!;
  await app.page.mouse.click(column.x + column.width / 2, line.y + line.height / 2);
}

/** Adds files to a project and commits them, so every task of it has them. */
function withFiles(shop: Project, files: Record<string, string>): Project {
  for (const [file, text] of Object.entries(files)) shop.write(file, text);
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'More files']);
  return shop;
}

/** Whether a popup of the editor is on screen whole: inside the window, and with nothing drawn over its corners. */
const shownWhole = (page: Page, selector: string) =>
  page.evaluate((selector) => {
    const popup = document.querySelector(selector);
    if (!popup) return { inWindow: false, onTop: false, top: 0, bottom: 0, above: false };
    const box = popup.getBoundingClientRect();
    const own = (x: number, y: number) => popup.contains(document.elementFromPoint(x, y));
    return {
      inWindow: box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth,
      onTop: own(box.left + 6, box.top + 6) && own(box.right - 6, box.bottom - 6) && own(box.left + 6, box.bottom - 6),
      top: box.top,
      bottom: box.bottom,
      above: popup.classList.contains('cm-tooltip-above'),
    };
  }, selector);

test.describe('Reading and getting around in the editor', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`G-15 selected code shows on every kind of line, with the keyboard in the editor and without: ${theme} theme`, async ({
      app,
      project,
    }) => {
      const shop = await project();
      await app.page.addInitScript((choice) => localStorage.setItem('ae.theme', choice), theme);
      await app.openHome();
      await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
      // Line 3 becomes the agent's, line 2 yours; lines 1 and 4 stay as they were.
      await app.letAgentEdit('Change the limit');
      await app.openFile(DEMO_FILE);
      await app.typeAtEndOf('windowMs', ' // mine');
      await expect(app.editor.locator('.cm-line-you')).toHaveCount(1);
      await expect(app.editor.locator('.cm-line-agent')).toHaveCount(1);

      // Nothing selected, and the caret under the code, on the empty last line.
      await app.editor.getByText('});').click();
      await app.page.keyboard.press('End');
      await app.page.keyboard.press('ArrowRight');
      await expect(app.page.getByText('Line 5, column 1', { exact: true })).toBeVisible();
      const places: { x: number; y: number }[] = [];
      for (const number of [1, 2, 3, 4]) places.push(await emptyPartOf(app, number));
      const colours = async () => {
        // What was just done is on screen first: the selection is drawn a frame after the editor knows of it,
        // and a colour read before that is the colour of the line as it was.
        await app.page.evaluate(
          () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        );
        const found: Colour[] = [];
        for (const place of places) found.push(await colourAt(app.page, place.x, place.y));
        return found;
      };
      const plain = await colours();

      // All four lines selected, from the end up: line 1 is then the one the caret is on.
      for (let step = 0; step < 4; step++) await app.page.keyboard.press('Shift+ArrowUp');
      await expect(app.page.getByText('Line 1, column 1', { exact: true })).toBeVisible();
      const selected = await colours();

      // The same selection with the keyboard somewhere else.
      await app.messageBox.focus();
      await expect(app.page.locator('.editor .cm-editor')).not.toHaveClass(/cm-focused/);
      const idle = await colours();

      // Nothing selected again, the caret still on line 1: what that line looks like by itself.
      await app.editor.getByText('loginLimiter').click();
      await expect(app.page.locator('.editor .cm-editor')).toHaveClass(/cm-focused/);
      const withCaret = (await colours())[0]!;

      // Each kind of line against itself unselected.
      const unselected = [withCaret, plain[1]!, plain[2]!, plain[3]!];
      const kinds = ['the line the caret is on', 'your line', 'the agent’s line', 'a plain line'];
      for (const [at, kind] of kinds.entries()) {
        const focused = contrast(selected[at]!, unselected[at]!);
        const away = contrast(idle[at]!, unselected[at]!);
        expect(focused, `${kind}, selected, against itself unselected`).toBeGreaterThan(1.3);
        expect(away, `${kind}, selected while the keyboard is elsewhere`).toBeGreaterThan(1.2);
      }
    });
  }

  test('G-16 the ground of a line runs on under its number, so no line reads as if it began with a space', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect(app.editor.locator('.cm-line-you')).toHaveCount(1);

    const found = await app.page.evaluate(() => {
      const line = document.querySelector('.editor .cm-line-you')!;
      const box = line.getBoundingClientRect();
      const columns = [...document.querySelectorAll('.editor .cm-gutter-you')].map((part) => ({
        ground: getComputedStyle(part).backgroundColor,
        box: part.getBoundingClientRect(),
      }));
      return {
        ground: getComputedStyle(line).backgroundColor,
        left: box.left,
        top: box.top,
        textAt: box.left + parseFloat(getComputedStyle(line).paddingLeft),
        columns: columns.map((column) => ({
          ground: column.ground,
          left: column.box.left,
          right: column.box.right,
          top: column.box.top,
        })),
      };
    });
    // The columns left of the line (the badge, the number, the arrow that folds) have the line's own ground…
    expect(found.columns.length).toBeGreaterThanOrEqual(3);
    for (const column of found.columns) {
      expect(column.ground).toBe(found.ground);
      expect(Math.abs(column.top - found.top)).toBeLessThan(1);
    }
    // …and reach it without a gap, so the ground is one band that begins far from the first letter.
    const bandFrom = Math.min(...found.columns.map((column) => column.left));
    const bandTo = Math.max(...found.columns.map((column) => column.right));
    expect(Math.abs(bandTo - found.left)).toBeLessThan(1);
    expect(found.textAt - bandFrom).toBeGreaterThan(50);
    // A ground that is see-through: what is selected behind it shows.
    expect(found.ground).toMatch(/^rgba\(.*, 0\.\d+\)$/);
  });

  test('G-17 the list of suggestions is never cut off by the frame of the editor: it lies over what is under the code, or opens upwards', async ({
    app,
    project,
  }) => {
    const many = Array.from({ length: 80 }, (_, at) =>
      at % 8 === 0 ? `def handler_${at}(request):` : `  value_${at} = compute(request, ${at})`,
    ).join('\n');
    const shop = withFiles(await project(), { 'main.py': `${many}\n` });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile('main.py');
    await expect(codeLine(app, 1)).toHaveText('def handler_0(request):');

    // The last line that is on screen whole.
    const last = await app.page.evaluate(() => {
      const frame = document.querySelector('.editor')!.getBoundingClientRect();
      const lines = [...document.querySelectorAll('.editor .cm-line')];
      const whole = lines.filter((line) => line.getBoundingClientRect().bottom <= frame.bottom - 1);
      return { number: lines.indexOf(whole[whole.length - 1]!) + 1, frameBottom: frame.bottom };
    });
    expect(last.number).toBeGreaterThan(10);
    await codeLine(app, last.number).click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' + val');
    await expect(completions(app).first()).toBeVisible();
    // More suggestions than fit between that line and the frame.
    expect(await completions(app).count()).toBeGreaterThan(4);

    await expect.poll(async () => (await shownWhole(app.page, '.cm-tooltip-autocomplete')).onTop).toBe(true);
    const list = await shownWhole(app.page, '.cm-tooltip-autocomplete');
    expect(list.inWindow).toBe(true);
    const line = (await codeLine(app, last.number).boundingBox())!;
    if (list.above) {
      // No room under the line in the whole window: the list stands over it and leaves the line readable.
      expect(list.bottom).toBeLessThan(line.y + line.height / 2);
    } else {
      // Room in the window, though not in the editor: the list goes on past the editor's frame.
      expect(list.top).toBeGreaterThan(line.y + line.height / 2);
      expect(list.bottom).toBeGreaterThan(last.frameBottom);
    }
  });

  test('G-18 a function is folded and unfolded by its arrow, by the keyboard and by the folded lines themselves; each file keeps its folds', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(APP_FILE);
    await expect(codeLine(app, 8)).toHaveText('export function addOrder(total: number): Order {');
    // Wait for the language: it says what folds.
    await expect(app.editor.locator('span', { hasText: /^export$/ }).first()).toBeVisible();
    await expect(foldArrows(app).first()).toBeVisible();

    // The arrow next to the line folds the body of the function into the line.
    await pressFoldArrow(app, 8);
    await expect(folded(app)).toHaveText('⋯ 4 lines');
    await expect(folded(app)).toHaveAccessibleName('4 lines folded. Press to unfold.');
    await expect(app.editor).not.toContainText('orders.push(order);');
    await expect(codeLine(app, 8)).toContainText('export function addOrder(total: number): Order {');
    await expect(foldArrows(app, '-closed')).toHaveCount(1);

    // The keyboard folds the function whose first line the caret is on, and unfolds it again.
    const mac = process.platform === 'darwin';
    await app.editor.getByText('listOrders').first().click();
    await app.page.keyboard.press(mac ? 'Meta+Alt+BracketLeft' : 'Control+Shift+BracketLeft');
    await expect(folded(app)).toHaveCount(2);
    await expect(app.editor).not.toContainText('return [...orders];');
    await app.page.keyboard.press(mac ? 'Meta+Alt+BracketRight' : 'Control+Shift+BracketRight');
    await expect(folded(app)).toHaveCount(1);
    await expect(app.editor).toContainText('return [...orders];');

    // Another file has folds of its own; coming back, this one is folded as it was left.
    await app.openFile('README.md');
    await expect(folded(app)).toHaveCount(0);
    await app.tab('app.ts').click();
    await expect(folded(app)).toHaveText('⋯ 4 lines');
    await expect(app.editor).not.toContainText('orders.push(order);');

    // A press on the folded lines opens them.
    await folded(app).click();
    await expect(folded(app)).toHaveCount(0);
    await expect(codeLine(app, 10)).toHaveText('  orders.push(order);');
    await expect(foldArrows(app, '-closed')).toHaveCount(0);
  });

  test('G-19 a file whose language is only coloured folds by its indentation; folded lines keep the marks of who wrote them', async ({
    app,
    project,
  }) => {
    const script = 'if true; then\n  echo one\n  echo two\nfi\necho three\n';
    const shop = withFiles(await project(), { 'run.sh': script });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile('run.sh');
    await expect(codeLine(app, 2)).toHaveText('  echo one');
    // One line has lines under it that stand further in: only that one has an arrow.
    await expect(foldArrows(app)).toHaveCount(1);

    // A line of your own inside what is folded next.
    await app.typeAtEndOf('echo two', ' # mine');
    await expect(app.editor.locator('.cm-line-you')).toHaveText('  echo two # mine');
    await app.editor.getByText('echo three').click();

    await pressFoldArrow(app, 1);
    await expect(folded(app)).toHaveText('⋯ 2 lines');
    await expect(app.editor).not.toContainText('echo one');
    await expect(app.editor.locator('.cm-line-you')).toHaveCount(0);
    // What comes after the folded lines is still there, right under them.
    await expect(codeLine(app, 2)).toHaveText('fi');

    await folded(app).click();
    await expect(codeLine(app, 3)).toHaveText('  echo two # mine');
    await expect(app.editor.locator('.cm-line-you')).toHaveText('  echo two # mine');
    await expect(yourBadge(app)).toHaveText('You');
  });
});

test.describe('Typing: the key that takes a suggestion, and indentation', () => {
  // Both are settings of the whole core: these tests have a core of their own, so no other test feels them.
  test.use({ freshCore: true });

  /** Types a new line that begins a word of the file and waits for the list. The editor ignores a key in the instant the list appears. */
  async function suggest(app: App) {
    await app.page.keyboard.type('\norde');
    await expect(completions(app).filter({ hasText: /^orders$/ })).toBeVisible();
    await app.page.waitForTimeout(200);
  }

  test('G-20 Tab takes a suggestion and Enter starts a new line, until Settings say otherwise; a change holds at once in an open file', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(APP_FILE);
    await app.editor.getByText('const orders: Order[] = [];').click();
    await app.page.keyboard.press('End');

    // As the editor comes: Tab takes the suggestion.
    await suggest(app);
    await app.page.keyboard.press('Tab');
    await expect(codeLine(app, 7)).toHaveText('orders');
    await expect(completions(app)).toHaveCount(0);
    // Enter starts a new line even while the list is open, and what was typed stays as typed.
    await app.page.keyboard.type(';');
    await suggest(app);
    await app.page.keyboard.press('Enter');
    await expect(codeLine(app, 8)).toHaveText('orde');
    await expect(completions(app)).toHaveCount(0);
    expect(await textOf(app, 9)).toBe('');
    // With no list open Tab indents, as it always did.
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('x;');
    expect(await textOf(app, 9)).toBe('  x;');

    // Enter chosen in Settings: it takes the suggestion, and Tab only indents.
    await core.request('settings.set', { acceptWith: 'enter' });
    await suggest(app);
    await app.page.keyboard.press('Tab');
    await expect.poll(() => textOf(app, 10)).toBe('  orde');
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.type(';');
    await suggest(app);
    await app.page.keyboard.press('Enter');
    await expect.poll(() => textOf(app, 11)).toBe('orders');

    // Either key.
    await core.request('settings.set', { acceptWith: 'either' });
    await app.page.keyboard.type(';');
    await suggest(app);
    await app.page.keyboard.press('Tab');
    await expect.poll(() => textOf(app, 12)).toBe('orders');
    await app.page.keyboard.type(';');
    await suggest(app);
    await app.page.keyboard.press('Enter');
    await expect.poll(() => textOf(app, 13)).toBe('orders');
  });

  test('G-21 a new file is indented as Settings say for its ending; a file that is indented already keeps its own; a change of Settings reaches open files', async ({
    app,
    core,
    project,
  }) => {
    const shop = withFiles(await project(), {
      'fresh.py': '# nothing yet\n',
      'old.py': 'def a():\n  return 1\n',
      'fresh.ts': '// nothing yet\n',
      'main.go': 'package main\n',
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });

    // No rule names Python: four spaces, as for all files.
    await app.openFile('fresh.py');
    await expect(indentation(app)).toHaveText('Indentation: 4 spaces');
    await expect(indentation(app)).toHaveAttribute('title', /^From the indentation for all files in Settings\./);
    await app.typeAtEndOf('# nothing yet', '\n');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('x = 1');
    expect(await textOf(app, 2)).toBe('    x = 1');

    // A file that is written with two spaces keeps them, and the status line says why.
    await app.openFile('old.py');
    await expect(indentation(app)).toHaveText('Indentation: 2 spaces, as the file is written');
    await expect(indentation(app)).toHaveAttribute('title', /Settings say 4 spaces for a file like this/);
    // Wait for the language: it knows that the line under `if` goes one step deeper.
    await expect(app.editor.locator('span', { hasText: /^def$/ })).toBeVisible();
    await app.typeAtEndOf('return 1', '\n');
    await app.page.keyboard.type('if a:\nb = 2');
    // The new line stands as deep as the one before it, and the line under `if` one step of two spaces deeper.
    expect(await textOf(app, 3)).toBe('  if a:');
    expect(await textOf(app, 4)).toBe('    b = 2');

    // The rules the editor comes with: two spaces for TypeScript, tabs for Go.
    await app.openFile('fresh.ts');
    await expect(indentation(app)).toHaveText('Indentation: 2 spaces');
    await expect(indentation(app)).toHaveAttribute('title', /^From the rule for js, jsx, ts, .* in Settings\./);
    await app.openFile('main.go');
    await expect(indentation(app)).toHaveText('Indentation: tabs');
    await app.typeAtEndOf('package main', '\n');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('x');
    expect(await textOf(app, 2)).toBe('\tx');

    // Settings change while the files are open: three spaces for all files, eight for TypeScript, no rule for Go.
    await core.request('settings.set', {
      indent: { size: 3, tabs: false, rules: [{ extensions: ['ts'], size: 8, tabs: false }] },
    });
    // The Go file has a line that starts with a tab by now: it keeps its tabs.
    await expect(indentation(app)).toHaveText('Indentation: tabs, as the file is written');
    await app.tab('fresh.ts').click();
    await expect(indentation(app)).toHaveText('Indentation: 8 spaces');
    await app.typeAtEndOf('// nothing yet', '\n');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('y');
    expect(await textOf(app, 2)).toBe('        y');
    // The Python file was given four spaces a moment ago, by hand: that is how it is written now.
    await app.tab('fresh.py').click();
    await expect(indentation(app)).toHaveText('Indentation: 4 spaces, as the file is written');
    await app.tab('old.py').click();
    await expect(indentation(app)).toHaveText('Indentation: 2 spaces, as the file is written');
  });

  test('G-37 the imports at the head of a file fold into one line; Settings open a file with them folded; a search and a jump to a definition open them; a problem in folded lines shows on their line', async ({
    app,
    core,
    project,
  }) => {
    const imports = [
      "import { one } from './one';",
      '// what may be asked for',
      "import { limits } from './limits';",
      "import { three } from './three';",
      '',
      'export const all = [one, limits, three];',
      '',
    ].join('\n');
    const shop = withFiles(await project(), {
      'src/limits/config.ts': imports,
      'src/more.ts': "import { one } from './one';\nimport { two } from './two';\n\nexport const both = [one, two];\n",
      'src/single.ts': "import { one } from './one';\n\nexport const only = one;\n",
      'inner.py': 'def main():\n    import os\n    import sys\n    return os, sys\n',
      'notes.practice': 'limits\n',
      'steps.practice': 'steps:\n  FIXME write them down\nlast\n',
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const mac = process.platform === 'darwin';

    // The line of the first import has the arrow of a line that folds, and no other line has one.
    await app.openFile('src/limits/config.ts');
    await expect(codeLine(app, 3)).toHaveText("import { limits } from './limits';");
    await expect(foldArrows(app)).toHaveCount(1);
    await pressFoldArrow(app, 1);
    await expect(folded(app)).toHaveText('⋯ 3 lines');
    await expect(codeLine(app, 1)).toContainText("import { one } from './one';");
    await expect(app.editor).not.toContainText("from './three'");
    await expect(codeLine(app, 3)).toHaveText('export const all = [one, limits, three];');
    // A press on the folded lines opens them; the keys fold and open the block from its first line, as they do a function.
    await folded(app).click();
    await expect(folded(app)).toHaveCount(0);
    await app.editor.getByText("from './one'").click();
    await app.page.keyboard.press(mac ? 'Meta+Alt+BracketLeft' : 'Control+Shift+BracketLeft');
    await expect(folded(app)).toHaveText('⋯ 3 lines');
    await app.page.keyboard.press(mac ? 'Meta+Alt+BracketRight' : 'Control+Shift+BracketRight');
    await expect(folded(app)).toHaveCount(0);

    // One import is nothing to fold away; imports inside a function belong to the function.
    await app.openFile('src/single.ts');
    await expect(codeLine(app, 3)).toHaveText('export const only = one;');
    await expect(foldArrows(app)).toHaveCount(0);
    await app.openFile('inner.py');
    await expect(app.editor.locator('span', { hasText: /^def$/ })).toBeVisible();
    await expect(foldArrows(app)).toHaveCount(1);
    await pressFoldArrow(app, 1);
    await expect(folded(app)).toHaveCount(1);
    await expect(codeLine(app, 1)).toContainText('def main():');
    await expect(app.editor).not.toContainText('import sys');

    // Settings: a file opens with its imports folded. A file that is open already stays as it is.
    await core.request('settings.set', { foldImports: true });
    await app.openFile('src/more.ts');
    await expect(folded(app)).toHaveText('⋯ 1 line');
    await expect(codeLine(app, 1)).toContainText("import { one } from './one';");
    await expect(app.editor).not.toContainText("from './two'");
    await app.tab('config.ts').click();
    await expect(codeLine(app, 4)).toHaveText("import { three } from './three';");
    await expect(folded(app)).toHaveCount(0);

    // A search inside the file that finds something among the folded imports opens them.
    await app.tab('more.ts').click();
    await app.editor.getByText('export const both').click();
    await app.page.keyboard.press('ControlOrMeta+f');
    const find = app.page.getByRole('textbox', { name: 'Find' });
    await find.pressSequentially('./two');
    await find.press('Enter');
    await expect(folded(app)).toHaveCount(0);
    await expect(app.editor.locator('.cm-searchMatch')).toHaveText('./two');
    await find.press('Escape');

    // Opened anew the file is folded; a jump to a definition that is one of its imports opens it.
    await app.page.getByRole('button', { name: 'Close config.ts' }).click();
    await app.openFile('src/limits/config.ts');
    await expect(folded(app)).toHaveText('⋯ 3 lines');
    await app.openFile('notes.practice');
    await expect(app.page.getByText('Language server on', { exact: true })).toBeVisible();
    await codeLine(app, 1).click({ position: { x: 24, y: 9 } });
    await app.page.keyboard.press('F12');
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 3, column 10', { exact: true })).toBeVisible();
    await expect(folded(app)).toHaveCount(0);
    await expect(codeLine(app, 3)).toHaveText("import { limits } from './limits';");

    // A problem in folded lines is not lost from sight: the line they are folded into is underlined for it.
    await app.openFile('steps.practice');
    await expect(app.editor.locator('.cm-lintRange-error')).toHaveText('FIXME');
    await expect(app.editor.locator('.cm-fold-problem')).toHaveCount(0);
    await pressFoldArrow(app, 1);
    await expect(folded(app)).toHaveText('⋯ 1 line');
    await expect(app.editor.locator('.cm-lintRange-error')).toHaveCount(0);
    await expect(app.editor.locator('.cm-fold-problem-error')).toHaveText('steps:⋯ 1 line');
    await expect(folded(app)).toHaveCSS('text-decoration-style', 'wavy');
    await folded(app).click();
    await expect(app.editor.locator('.cm-fold-problem')).toHaveCount(0);
  });

  test('G-38 the first lines of the blocks around the top of the screen stay pinned above the code; a press goes to the line; nothing that is scrolled to ends up under them', async ({
    app,
    core,
    project,
  }) => {
    const steps = Array.from({ length: 60 }, (_, n) => `        log('step ${n + 1}');`);
    const code = [
      'export class Orders {', // 1
      '  private orders: number[] = [];', // 2
      '', // 3
      '  add(total: number): number {', // 4
      '    for (const order of this.orders) {', // 5
      '      if (order === total) {', // 6
      ...steps, // 7 to 66
      '      }', // 67
      '    }', // 68
      '    return total;', // 69
      '  }', // 70
      '}', // 71
      ...Array.from({ length: 80 }, (_, n) => `export const after${n + 1} = ${n + 1};`),
      '',
    ].join('\n');
    const names = Array.from({ length: 40 }, (_, n) => `argument${n + 1}: number`).join(', ');
    const wide = [`export function wide(${names}) {`, ...steps, '}', ''].join('\n');
    const shop = withFiles(await project(), { 'src/orders.ts': code, 'src/wide.ts': wide });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile('src/orders.ts');
    const keyword = app.editor.locator('span', { hasText: /^export$/ }).first();
    await expect(keyword).toBeVisible();
    const colourOf = (span: Locator) => span.evaluate((element) => getComputedStyle(element).color);
    const keywordColour = await colourOf(keyword);

    const scroller = app.page.locator('.editor .cm-scroller');
    const rows = app.page.locator('.editor .cm-pinned-line');
    const pinned = app.page.locator('.editor .cm-pinned-line .cm-pinned-code');
    const numbers = app.page.locator('.editor .cm-pinned-line .cm-pinned-number');
    const frame = app.page.locator('.editor .cm-pinned-rows');
    const lineHeight = (await codeLine(app, 1).boundingBox())!.height;
    /** Scrolls so that the line with this number is the first on screen, with `into` pixels of it scrolled away. */
    const scrollTo = (number: number, into = 0) =>
      scroller.evaluate((element, top) => element.scrollTo({ top }), 10 + (number - 1) * lineHeight + into);
    /** How far under the top of the editor something begins. No number while it is being drawn anew. */
    const under = async (what: Locator) => {
      const [box, top] = [await what.boundingBox(), await scroller.boundingBox()];
      return box && top ? box.y - top.y : Number.NaN;
    };
    const pinnedBottom = async () => (await frame.boundingBox())?.height ?? Number.NaN;
    /** Waits until something begins under the pinned lines, where it can be seen. */
    const inSightUnderPinned = (what: Locator) =>
      expect.poll(async () => (await under(what)) - (await pinnedBottom())).toBeGreaterThanOrEqual(-1);

    // At the top of the file every first line is in sight: nothing is pinned.
    await expect(rows).toHaveCount(0);

    // Deep inside the method: the class, the method, the loop and the condition, outermost first, each a line of code.
    await scrollTo(30);
    await expect(pinned).toHaveText([
      'export class Orders {',
      'add(total: number): number {',
      'for (const order of this.orders) {',
      'if (order === total) {',
    ]);
    await expect(numbers).toHaveText(['1', '4', '5', '6']);
    expect(await pinned.nth(1).evaluate((row) => row.textContent)).toBe('  add(total: number): number {');
    expect(await colourOf(pinned.first().locator('span', { hasText: /^export$/ }))).toBe(keywordColour);
    // They stand at the very top, one line each, with their numbers under the numbers of the lines.
    await expect.poll(async () => Math.abs(await under(frame))).toBeLessThan(1);
    await expect.poll(async () => Math.abs((await pinnedBottom()) - 4 * lineHeight)).toBeLessThan(1);
    // A line number on screen: the gutter also keeps elements that are not drawn, which have no box.
    const realNumber = (await app.page
      .locator('.editor .cm-lineNumbers .cm-gutterElement:visible')
      .last()
      .boundingBox())!;
    const pinnedNumber = (await numbers.first().boundingBox())!;
    expect(Math.abs(realNumber.x + realNumber.width - (pinnedNumber.x + pinnedNumber.width))).toBeLessThan(1);
    // A copy for the eyes: a screen reader is given the lines once, in the code.
    await expect(app.page.locator('.editor .cm-pinned')).toHaveAttribute('aria-hidden', 'true');

    // The end of a block pushes its line out: the condition ends on line 67, and its row gives way to it.
    await scrollTo(64, lineHeight / 2);
    await expect(rows).toHaveCount(4);
    await expect.poll(async () => Math.abs((await under(rows.nth(3))) - 2.5 * lineHeight)).toBeLessThan(1.5);
    await scrollTo(65, lineHeight / 2 + 2);
    await expect(pinned).toHaveText([
      'export class Orders {',
      'add(total: number): number {',
      'for (const order of this.orders) {',
    ]);
    // Past the class nothing is pinned.
    await scrollTo(90);
    await expect(rows).toHaveCount(0);

    // A press on a pinned line goes to the line: the caret is on it, and it is in sight under what is still pinned.
    await scrollTo(30);
    await expect(rows).toHaveCount(4);
    await rows.nth(1).click();
    await expect(statusPlace(app)).toHaveText('Line 4, column 1');
    await expect(app.editor).toBeFocused();
    await expect(pinned).toHaveText(['export class Orders {']);
    const method = app.editor.locator('.cm-line', { hasText: 'add(total: number): number {' });
    await expect(method).toBeInViewport();
    await inSightUnderPinned(method);

    // A search from far below finds a line inside the method: the match is in sight, under the four pinned lines.
    await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await expect(rows).toHaveCount(0);
    await app.page.keyboard.press('ControlOrMeta+f');
    const find = app.page.getByRole('textbox', { name: 'Find' });
    await find.pressSequentially("'step 30'");
    await find.press('Enter');
    const match = app.editor.locator('.cm-searchMatch-selected');
    await expect(match).toBeInViewport();
    await expect(rows).toHaveCount(4);
    await inSightUnderPinned(match);
    await find.press('Escape');
    // The caret walks up under the pinned lines and stays in sight. The first press only lets go of the match.
    for (let press = 0; press < 7; press++) await app.page.keyboard.press('ArrowUp');
    await expect(statusPlace(app)).toHaveText(/^Line 30, column \d+$/);
    const caretLine = app.editor.locator('.cm-activeLine');
    await expect(caretLine).toHaveText("log('step 24');");
    await inSightUnderPinned(caretLine);

    // A folded block is one line already and is not pinned: the class and the method around it are.
    await scrollTo(1);
    await expect(rows).toHaveCount(0);
    await expect(codeLine(app, 5)).toHaveText('    for (const order of this.orders) {');
    await pressFoldArrow(app, 5);
    await expect(folded(app)).toHaveText('⋯ 63 lines');
    await scrollTo(5, 5);
    await expect(pinned).toHaveText(['export class Orders {', 'add(total: number): number {']);
    await scrollTo(1);
    await expect(rows).toHaveCount(0);
    await folded(app).click();
    await expect(folded(app)).toHaveCount(0);

    // Settings: fewer lines keep the innermost; turned off, the editor is as it was before; on again, they are back.
    await scrollTo(30);
    await expect(rows).toHaveCount(4);
    await core.request('settings.set', { pinnedMost: 2 });
    await expect(pinned).toHaveText(['for (const order of this.orders) {', 'if (order === total) {']);
    await core.request('settings.set', { pinned: false });
    await expect(app.page.locator('.editor .cm-pinned')).toHaveCount(0);
    await expect(app.editor.getByText("log('step 30');")).toBeInViewport();
    await core.request('settings.set', { pinned: true, pinnedMost: 5 });
    await expect(rows).toHaveCount(4);

    // A first line longer than the editor is wide is cut, not wrapped: its row is one line high.
    await app.openFile('src/wide.ts');
    await expect(codeLine(app, 1)).toContainText('export function wide(argument1: number');
    expect((await codeLine(app, 1).boundingBox())!.height).toBeGreaterThan(lineHeight * 1.5);
    await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight / 2 }));
    await expect(pinned).toHaveText([/^export function wide\(argument1: number, /]);
    await expect.poll(async () => Math.abs((await pinnedBottom()) - lineHeight)).toBeLessThan(1);
    await expect(pinned.first()).toHaveCSS('white-space', 'pre');

    // Two panes of one file have pinned lines of their own, each for where it is scrolled.
    await app.tab('orders.ts').click();
    await expect(rows).toHaveCount(4);
    await app.page.getByRole('button', { name: 'Split to the right' }).click();
    const left = app.page.getByRole('group', { name: 'Pane 1 of 2' });
    const right = app.page.getByRole('group', { name: 'Pane 2 of 2' });
    await expect(right.getByRole('textbox', { name: 'Code' })).toContainText("log('step");
    await expect(left.locator('.cm-pinned-line')).toHaveCount(4);
    await right.locator('.cm-scroller').evaluate((element) => element.scrollTo({ top: 0 }));
    await expect(right.getByRole('textbox', { name: 'Code' })).toContainText('export class Orders {');
    await expect(right.locator('.cm-pinned-line')).toHaveCount(0);
    await expect(left.locator('.cm-pinned-line')).toHaveCount(4);
    await right.locator('.cm-scroller').evaluate((element, top) => element.scrollTo({ top }), 10 + 10 * lineHeight);
    await expect(right.locator('.cm-pinned-line .cm-pinned-code')).toHaveText([
      'export class Orders {',
      'add(total: number): number {',
      'for (const order of this.orders) {',
      'if (order === total) {',
    ]);
    await left.locator('.cm-scroller').evaluate((element) => element.scrollTo({ top: 0 }));
    await expect(left.locator('.cm-pinned-line')).toHaveCount(0);
    await expect(right.locator('.cm-pinned-line')).toHaveCount(4);
  });

  test('G-39 an abbreviation is the first suggestion and becomes code when it is taken: ! is the skeleton of a page, tags and properties expand, a statement comes with its gaps; nothing is offered in Markdown or inside quotes', async ({
    app,
    core,
    project,
  }) => {
    const shop = withFiles(await project(), {
      'site/index.html': '',
      'site/list.html': '<body>\n\n</body>\n',
      'site/site.css': 'a {\n\n}\n',
      'site/notes.md': '# Notes\n\n',
      'site/code.ts': "const text = '';\n\n",
      'site/shop.py': 'class Shop:\n    pass\n',
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    /** The row of an abbreviation in the list: what was typed, and what it becomes. */
    const row = (typed: string, becomes: string) =>
      completions(app).first().filter({ hasText: typed }).filter({ hasText: becomes });
    /** Presses the key that takes a suggestion. The editor ignores a key in the instant the list appears. */
    const take = async (key: 'Tab' | 'Enter') => {
      await app.page.waitForTimeout(200);
      await app.page.keyboard.press(key);
      await expect(completions(app)).toHaveCount(0);
    };
    /** Long enough for a list to open, where none is to open. */
    const noList = async () => {
      await app.page.waitForTimeout(400);
      await expect(completions(app)).toHaveCount(0);
    };

    // An empty page: ! is offered with what it becomes, and stays a ! until the suggestion is taken.
    await app.openFile('site/index.html');
    await expect(app.editor).toHaveAttribute('data-language', 'html');
    await app.editor.click();
    await app.page.keyboard.type('!');
    await expect(row('!', '<!DOCTYPE html> …')).toBeVisible();
    await expect(completions(app)).toHaveCount(1);
    expect(await textOf(app, 1)).toBe('!');
    // What it becomes is shown whole beside the list.
    await expect(app.page.locator('.cm-abbreviation-whole')).toContainText('<title>Document</title>');
    await take('Tab');
    await expect(codeLine(app, 1)).toHaveText('<!DOCTYPE html>');
    expect(await textOf(app, 2)).toBe('<html lang="en">');
    expect(await textOf(app, 5)).toBe('  <meta name="viewport" content="width=device-width, initial-scale=1.0">');
    expect(await textOf(app, 11)).toBe('</html>');
    // The caret is in the title, on the word to write over; Tab goes on to the body.
    await expect(statusPlace(app)).toHaveText('Line 6, column 18');
    await app.page.keyboard.type('Shop');
    expect(await textOf(app, 6)).toBe('  <title>Shop</title>');
    await app.page.keyboard.press('Tab');
    await expect(statusPlace(app)).toHaveText('Line 9, column 3');
    await app.page.keyboard.type('Open all night');
    expect(await textOf(app, 9)).toBe('  Open all night');

    // Tags inside one another and a number of them. Escape hides the suggestion, and the text stays as typed.
    await app.openFile('site/list.html');
    await expect(app.editor).toHaveAttribute('data-language', 'html');
    await codeLine(app, 2).click();
    await app.page.keyboard.type('ul>li*3');
    await expect(row('ul>li*3', '<ul> …')).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(completions(app)).toHaveCount(0);
    expect(await textOf(app, 2)).toBe('ul>li*3');
    await app.page.keyboard.press('Backspace');
    await app.page.keyboard.type('2');
    await expect(row('ul>li*2', '<ul> …')).toBeVisible();
    await take('Tab');
    expect([await textOf(app, 2), await textOf(app, 3), await textOf(app, 4), await textOf(app, 5)]).toEqual([
      '<ul>',
      '  <li></li>',
      '  <li></li>',
      '</ul>',
    ]);
    await app.page.keyboard.type('one');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('two');
    expect([await textOf(app, 3), await textOf(app, 4)]).toEqual(['  <li>one</li>', '  <li>two</li>']);
    // In the middle of a sentence a word that is also a tag is a word.
    await app.typeAtEndOf('</ul>', '\nthe main');
    await noList();

    // Enter chosen in Settings takes an abbreviation as it takes any suggestion: a property in a style sheet.
    await core.request('settings.set', { acceptWith: 'enter' });
    await app.openFile('site/site.css');
    await expect(app.editor).toHaveAttribute('data-language', 'css');
    await codeLine(app, 2).click();
    await app.page.keyboard.type('m10');
    await expect(row('m10', 'margin: 10px;')).toBeVisible();
    await take('Enter');
    expect(await textOf(app, 2)).toBe('margin: 10px;');
    await app.page.keyboard.press('Enter');
    await app.page.keyboard.type('df');
    await expect(row('df', 'display: flex;')).toBeVisible();
    await take('Enter');
    // The new line stands inside the block, one step in, and the property is written there.
    expect(await textOf(app, 3)).toBe('  display: flex;');
    await core.request('settings.set', { acceptWith: 'tab' });

    // Markdown has no abbreviations, and neither has a text in quotes.
    await app.openFile('site/notes.md');
    await expect(app.editor).toHaveAttribute('data-language', 'markdown');
    await codeLine(app, 3).click();
    await app.page.keyboard.type('ul>li*3');
    await noList();
    // Tab does what it does with no list open: it indents the line.
    await app.page.keyboard.press('Tab');
    expect(await textOf(app, 3)).toBe('  ul>li*3');
    await app.openFile('site/code.ts');
    await expect(app.editor).toHaveAttribute('data-language', 'typescript');
    await app.typeAtEndOf("const text = '';", '');
    await app.page.keyboard.press('ArrowLeft');
    await app.page.keyboard.press('ArrowLeft');
    await app.page.keyboard.type('clg');
    await noList();
    expect(await textOf(app, 1)).toBe("const text = 'clg';");
    // On a line of its own the same letters are a statement.
    await codeLine(app, 2).click();
    await app.page.keyboard.type('clg');
    await expect(row('clg', 'console.log();')).toBeVisible();
    await take('Tab');
    await app.page.keyboard.type('text');
    expect(await textOf(app, 2)).toBe('console.log(text);');

    // A statement of Python, first in the list before what the language itself suggests for the same letters.
    await app.openFile('site/shop.py');
    await expect(app.editor).toHaveAttribute('data-language', 'python');
    await app.typeAtEndOf('    pass', '\n');
    await app.page.keyboard.type('def');
    await expect(row('def', 'def name(): …')).toBeVisible();
    await expect(completions(app).nth(1)).toBeVisible();
    await take('Tab');
    expect([await textOf(app, 3), await textOf(app, 4)]).toEqual(['    def name():', '        pass']);
    // The name is offered as soon as it is written, being a name now. Tab goes on to the next gap all the same.
    await app.page.keyboard.type('total');
    await expect(completions(app).first()).toHaveText('total');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('self');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('return 0');
    expect([await textOf(app, 3), await textOf(app, 4)]).toEqual(['    def total(self):', '        return 0']);

    // Turned off in Settings, the same letters get what the language suggests and no abbreviation.
    await core.request('settings.set', { abbreviations: false });
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.type('\ndef');
    await expect(completions(app).first()).toBeVisible();
    await expect(completions(app).filter({ hasText: 'def name(): …' })).toHaveCount(0);
    await app.page.keyboard.press('Escape');
    await app.tab('list.html').click();
    await app.typeAtEndOf('the main', '\nul>li*3');
    await noList();
  });

  test('G-40 the snippets a project brings in its files are offered in their language and taken with their gaps; a broken file is said under the code while the rest is offered, and a file that changes is read anew', async ({
    app,
    project,
  }) => {
    const shop = withFiles(await project(), {
      '.vscode/team.code-snippets': [
        '{',
        '  // What the team logs with.',
        '  "Log a value": {',
        '    "scope": "typescript,javascript",',
        '    "prefix": ["lg", "logv"],',
        '    "body": ["console.log(\'${1:value}:\', $1);", "$0"],',
        '    "description": "Log a value with its name",',
        '  },',
        '  "Header": { "prefix": "hdr", "body": "// $TM_FILENAME: ${1:what it is for}" },',
        '}',
        '',
      ].join('\n'),
      '.agent-editor/ours.code-snippets':
        '{ "Guard": { "scope": "python", "prefix": "guard", "body": ["if ${1:value} is None:", "\\treturn ${2:None}"] } }\n',
      '.vscode/broken.code-snippets':
        '{\n  "A": { "prefix": "aa", "body": "one" }\n  "B": { "prefix": "bb", "body": "two" }\n}\n',
      'src/code.ts': 'const total = 1;\n\n\n',
      'shop.py': 'def total(value):\n    pass\n',
      'notes.md': '# Notes\n\n',
    });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const row = (typed: string, becomes: string) =>
      completions(app).first().filter({ hasText: typed }).filter({ hasText: becomes });
    const take = async () => {
      await app.page.waitForTimeout(200);
      await app.page.keyboard.press('Tab');
      await expect(completions(app)).toHaveCount(0);
    };
    const broken = app.page.locator('.statusline .snippet-problem');

    // A snippet of the team in the language it names: first in the list, with what its file says of it.
    await app.openFile('src/code.ts');
    await expect(app.editor).toHaveAttribute('data-language', 'typescript');
    await codeLine(app, 2).click();
    await app.page.keyboard.type('lg');
    await expect(row('lg', "console.log('value:', value); …")).toBeVisible();
    await expect(app.page.locator('.cm-abbreviation-about')).toHaveText('Log a value with its name');
    await take();
    // The gap stands in two places and is written in both at once; Tab goes on to where the snippet ends.
    await app.page.keyboard.type('total');
    expect(await textOf(app, 2)).toBe("console.log('total:', total);");
    await app.page.keyboard.press('Tab');
    await expect(statusPlace(app)).toHaveText('Line 3, column 1');
    // A snippet for every language, with the name of the file filled in.
    await app.page.keyboard.type('hdr');
    await expect(row('hdr', '// code.ts: what it is for')).toBeVisible();
    await take();
    await app.page.keyboard.type('the totals');
    expect(await textOf(app, 3)).toBe('// code.ts: the totals');

    // The file that is broken is named under the code, with the line; the snippets of the other files are there.
    await expect(broken).toHaveText('A snippet file is broken: .vscode/broken.code-snippets');
    await expect(broken).toHaveAttribute('title', /A comma or } was expected here \(line 3, column 3\)\./);

    // The editor's own file of snippets, in Python: indented as the file is.
    await app.openFile('shop.py');
    await expect(app.editor).toHaveAttribute('data-language', 'python');
    await app.typeAtEndOf('    pass', '\nguard');
    await expect(row('guard', 'if value is None: …')).toBeVisible();
    await take();
    expect([await textOf(app, 3), await textOf(app, 4)]).toEqual(['    if value is None:', '        return None']);
    // What is written for TypeScript is not offered in Python, and a snippet for every language not in Markdown.
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.press('End');
    await app.page.keyboard.type('\nlg');
    await app.page.waitForTimeout(400);
    await expect(completions(app).filter({ hasText: 'console.log' })).toHaveCount(0);
    await app.page.keyboard.press('Escape');
    await app.openFile('notes.md');
    await expect(app.editor).toHaveAttribute('data-language', 'markdown');
    await codeLine(app, 3).click();
    await app.page.keyboard.type('hdr');
    await app.page.waitForTimeout(400);
    await expect(completions(app)).toHaveCount(0);

    // A press on the words opens the broken file. Mended and saved, its snippets are offered and the words go.
    await broken.click();
    await expect(app.tab('broken.code-snippets')).toHaveAttribute('aria-selected', 'true');
    await app.typeAtEndOf('"A": { "prefix": "aa", "body": "one" }', ',');
    await app.saveWithKeyboard();
    await expect(broken).toHaveCount(0);
    await app.tab('code.ts').click();
    await app.typeAtEndOf('// code.ts: the totals', '\nbb');
    await expect(row('bb', 'two')).toBeVisible();
    await take();
    expect(await textOf(app, 4)).toBe('two');

    // A file of snippets written from outside the editor is read too: what is wrong in it is said, the rest offered.
    writeIn(
      await app.folderOf(taskId),
      '.agent-editor/more.code-snippets',
      '{ "Fresh": { "prefix": "fresh", "body": "made outside" }, "Empty": {} }\n',
    );
    await expect(broken).toHaveText('A snippet file is broken: .agent-editor/more.code-snippets');
    await expect(broken).toHaveAttribute('title', /"Empty" has no "prefix"/);
    await app.page.keyboard.type('\nfresh');
    await expect(row('fresh', 'made outside')).toBeVisible();
  });

  test('G-41 an empty Dockerfile, workflow or page says what it can start as, and gets its skeleton for ! or when suggestions are asked for; nothing is written by itself', async ({
    app,
    core,
    project,
  }) => {
    const shop = withFiles(await project(), {
      Dockerfile: '',
      'docker/web.dockerfile': '',
      'api/Dockerfile.dev': 'FROM alpine\n',
      '.github/workflows/ci.yml': '',
      'site/index.html': '',
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const row = (becomes: string) => completions(app).first().filter({ hasText: '!' }).filter({ hasText: becomes });
    const take = async (key: 'Tab' | 'Enter' = 'Tab') => {
      await app.page.waitForTimeout(200);
      await app.page.keyboard.press(key);
      await expect(completions(app)).toHaveCount(0);
    };
    const hint = app.editor.locator('.cm-placeholder');

    // An empty Dockerfile: the grey words say what to type, and the file itself stays empty.
    await app.openFile('Dockerfile');
    await expect(hint).toHaveText('Type ! and press Tab for the skeleton of a Dockerfile.');
    await expect(app.saved).toBeVisible();
    await app.editor.click();
    await app.page.keyboard.type('!');
    await expect(hint).toHaveCount(0);
    await expect(row('FROM image:tag …')).toBeVisible();
    await expect(completions(app)).toHaveCount(1);
    expect(await textOf(app, 1)).toBe('!');
    await take();
    // The gaps are walked with Tab, from the image on.
    await app.page.keyboard.type('node');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('22');
    expect([await textOf(app, 1), await textOf(app, 3), await textOf(app, 5), await textOf(app, 9)]).toEqual([
      'FROM node:22',
      'WORKDIR /app',
      'COPY . .',
      'CMD ["command"]',
    ]);

    // A Dockerfile with something in it is left alone: ! is an exclamation mark there, and no words are shown.
    await app.openFile('api/Dockerfile.dev');
    await expect(hint).toHaveCount(0);
    await app.typeAtEndOf('FROM alpine', '\n!');
    await app.page.waitForTimeout(400);
    await expect(completions(app)).toHaveCount(0);

    // A workflow, asked for with the key that asks for suggestions: YAML, indented as the file is.
    await app.openFile('.github/workflows/ci.yml');
    await expect(app.editor).toHaveAttribute('data-language', 'yaml');
    await expect(hint).toHaveText('Type ! and press Tab for the skeleton of a workflow.');
    await app.editor.click();
    await app.page.keyboard.press('Control+Space');
    await expect(row('name: CI …')).toBeVisible();
    await take();
    await app.page.keyboard.type('Checks');
    expect([
      await textOf(app, 1),
      await textOf(app, 4),
      await textOf(app, 5),
      await textOf(app, 9),
      await textOf(app, 12),
    ]).toEqual(['name: Checks', '  push:', '    branches: [main]', '  build:', '      - uses: actions/checkout@v4']);

    // A page: the same skeleton ! gives, when suggestions are asked for in the empty file.
    await app.openFile('site/index.html');
    await expect(app.editor).toHaveAttribute('data-language', 'html');
    await expect(hint).toHaveText('Type ! and press Tab for the skeleton of a page.');
    await app.editor.click();
    await app.page.keyboard.press('Control+Space');
    await expect(row('<!DOCTYPE html> …')).toBeVisible();
    await take();
    await expect(codeLine(app, 1)).toHaveText('<!DOCTYPE html>');

    // The words name the key chosen in Settings, and are gone with abbreviations turned off.
    await core.request('settings.set', { acceptWith: 'enter' });
    await app.openFile('docker/web.dockerfile');
    await expect(hint).toHaveText('Type ! and press Enter for the skeleton of a Dockerfile.');
    await app.editor.click();
    await app.page.keyboard.type('!');
    await expect(row('FROM image:tag …')).toBeVisible();
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.press('Backspace');
    await core.request('settings.set', { abbreviations: false });
    await expect(hint).toHaveCount(0);
    await app.page.keyboard.type('!');
    await app.page.waitForTimeout(400);
    await expect(completions(app)).toHaveCount(0);
  });

  test('G-42 tags are abbreviated in a template of a page, and not inside a mark of the template language or in a template of something else', async ({
    app,
    project,
  }) => {
    const shop = withFiles(await project(), {
      'templates/page.html.j2': '{% extends "base.html" %}\n{% block body %}\n\n{% endblock %}\n',
      'templates/show.erb': '<% if admin %>\n\n<% end %>\n',
      'roles/site.yml.j2': 'name: {{ name }}\n\n',
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const row = (typed: string, becomes: string) =>
      completions(app).first().filter({ hasText: typed }).filter({ hasText: becomes });
    const take = async () => {
      await app.page.waitForTimeout(200);
      await app.page.keyboard.press('Tab');
      await expect(completions(app)).toHaveCount(0);
    };
    const noList = async () => {
      await app.page.waitForTimeout(400);
      await expect(completions(app)).toHaveCount(0);
    };

    // A template of Jinja that is a page: coloured as a page, and its text is a place for tags.
    await app.openFile('templates/page.html.j2');
    await expect(app.editor).toHaveAttribute('data-language', 'html');
    await codeLine(app, 3).click();
    await app.page.keyboard.type('ul>li*2');
    await expect(row('ul>li*2', '<ul> …')).toBeVisible();
    await take();
    // A file of this ending has no indentation of its own in Settings: the one for all files, four spaces.
    expect([await textOf(app, 3), await textOf(app, 4), await textOf(app, 6)]).toEqual([
      '<ul>',
      '    <li></li>',
      '</ul>',
    ]);
    // Right after a mark a tag can start; inside the mark the same letters are the template's own.
    await app.typeAtEndOf('{% block body %}', 'p');
    await expect(row('p', '<p></p>')).toBeVisible();
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.press('Backspace');
    for (let step = 0; step < 3; step++) await app.page.keyboard.press('ArrowLeft');
    await app.page.keyboard.type(' div');
    await noList();
    expect(await textOf(app, 2)).toBe('{% block body div %}');

    // ERB, the same way.
    await app.openFile('templates/show.erb');
    await expect(app.editor).toHaveAttribute('data-language', 'html');
    await codeLine(app, 2).click();
    await app.page.keyboard.type('div.card');
    await expect(row('div.card', '<div class="card"></div>')).toBeVisible();
    await take();
    expect(await textOf(app, 2)).toBe('<div class="card"></div>');

    // A template of YAML is YAML: no tags are meant there.
    await app.openFile('roles/site.yml.j2');
    await expect(app.editor).toHaveAttribute('data-language', 'yaml');
    await codeLine(app, 2).click();
    await app.page.keyboard.type('ul>li*3');
    await noList();
  });

  test('G-23 thin lines show how deep each line of code is, and run on through the empty lines of a block', async ({
    app,
    project,
  }) => {
    const shop = withFiles(await project(), {
      'wallets.py': [
        'class Wallets:',
        '    def balance(self, name):',
        '        if name is None:',
        '            raise KeyError(name)',
        '',
        '        return 1',
        '',
        'def main():',
        '    pass',
        '',
      ].join('\n'),
      'tail.ts': ['export function tail() {', '  if (true) {', '    work();', '', '  }', '}', ''].join('\n'),
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    /** For every line of the open file: how many lines it is drawn with, and how wide a step is. */
    const drawn = () =>
      app.editor.locator('.cm-line').evaluateAll((lines) =>
        lines.map((line) => {
          const style = getComputedStyle(line);
          const guided = line.classList.contains('cm-guided') && style.backgroundImage.includes('gradient');
          return guided ? `${style.getPropertyValue('--guides')}x${style.getPropertyValue('--guide-step')}` : '';
        }),
      );

    // Python, four spaces a step. The empty line inside the method is as deep as the line after it; the one
    // after the class has none, for in Python the block ended with its last line.
    await app.openFile('wallets.py');
    await expect.poll(drawn).toEqual(['', '1x4', '2x4', '3x4', '2x4', '2x4', '', '', '1x4', '']);

    // TypeScript, two spaces a step. The empty line before the closing bracket is still inside the block.
    await app.openFile('tail.ts');
    await expect.poll(drawn).toEqual(['', '1x2', '2x2', '2x2', '1x2', '', '']);

    // A line typed deeper gets its lines as it is typed.
    await app.typeAtEndOf('work();', '\n  deeper();');
    await expect.poll(async () => (await drawn())[3]).toBe('3x2');
  });

  test('G-24 names in code are told apart by colour: what is called, a type, and the name an argument is passed under', async ({
    app,
    project,
  }) => {
    const shop = withFiles(await project(), {
      'wallets.py': [
        'def is_wallet_exist(wallet_name: str) -> bool:',
        '    return lookup(wallet_name, status_code=404)',
        '',
        'def add(operation: Optional[typing.Any] = None):',
        '    pass',
        '',
      ].join('\n'),
      'wallets.ts': [
        'export function addIncome(wallet: Wallet): Wallet {',
        '  return save(wallet, { statusCode: 200 });',
        '}',
        '',
      ].join('\n'),
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    /**
     * The colour a word of the code is drawn in: the first place it stands at, or the place numbered `at`.
     * Words in a colour of their own are pieces of their own; plain ones run on with what is around them.
     */
    const colourOf = (word: string, at = 0) =>
      app.page.locator('.editor .cm-content').evaluate(
        (content, [wanted, place]) => {
          const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
          let seen = 0;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.textContent ?? '';
            for (let from = text.indexOf(wanted); from >= 0; from = text.indexOf(wanted, from + wanted.length)) {
              if (seen++ === place) return getComputedStyle(node.parentElement!).color;
            }
          }
          throw new Error(`"${wanted}" is not in the code ${place + 1} times`);
        },
        [word, at] as const,
      );

    // Python: the grammar knows what is called; the editor adds the types and the names of passed arguments.
    await app.openFile('wallets.py');
    await expect(app.editor.locator('.cm-name-given')).toHaveText(['status_code']);
    const plain = await colourOf('wallet_name');
    const called = await colourOf('is_wallet_exist');
    const type = await colourOf('str');
    const given = await colourOf('status_code');
    expect(new Set([plain, called, type, given]).size).toBe(4);
    expect(await colourOf('lookup')).toBe(called);
    for (const name of ['bool', 'Optional', 'typing', 'Any']) expect(await colourOf(name)).toBe(type);
    // The same name as a value is a variable like any other.
    expect(await colourOf('wallet_name', 1)).toBe(plain);
    expect(await colourOf('operation')).toBe(plain);

    // TypeScript says all of it in its grammar, and gets the same three colours.
    await app.openFile('wallets.ts');
    await expect(app.page.locator('.editor .cm-content')).toContainText('addIncome');
    // The language is fetched in the background: its colours come a moment after the text.
    await expect.poll(() => colourOf('addIncome')).toBe(called);
    expect(await colourOf('save')).toBe(called);
    expect(await colourOf('Wallet')).toBe(type);
    expect(await colourOf('statusCode')).toBe(given);
    expect(await colourOf('wallet')).toBe(plain);
  });

  test('G-32 a file that is only looked at gives its tab to the next one; typing, or two presses, keep it open', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const tabs = app.page.getByRole('group', { name: 'Open files' }).getByRole('tab');
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replace(/[.]/g, '\\.')}`) });
    const looked = (name: string) => expect(app.tab(name)).toHaveClass(/passing/);
    const kept = (name: string) => expect(app.tab(name)).not.toHaveClass(/passing/);

    // One press on a file after another: one tab, for the file pressed last.
    await row('README.md').click();
    await expect(tabs).toHaveText(['README.md']);
    await looked('README.md');
    await expect(app.tab('README.md')).toHaveAccessibleDescription(/^Only looked at/);
    await row('package.json').click();
    await expect(tabs).toHaveText(['package.json']);
    await row('compose.yaml').click();
    await expect(tabs).toHaveText(['compose.yaml']);
    await expect(app.editor).toContainText('services');

    // Two presses on a row open the file to stay; the next one looked at gets a tab of its own.
    await row('README.md').dblclick();
    await expect(tabs).toHaveText(['README.md']);
    await kept('README.md');
    await row('package.json').click();
    await expect(tabs).toHaveText(['README.md', 'package.json']);
    await looked('package.json');
    // Two presses on the tab keep it too.
    await app.tab('package.json').dblclick();
    await kept('package.json');
    await row('compose.yaml').click();
    await expect(tabs).toHaveText(['README.md', 'package.json', 'compose.yaml']);

    // A key typed into a file that is only looked at keeps it open.
    await looked('compose.yaml');
    await app.editor.getByText('services').first().click();
    await app.page.keyboard.press('End');
    await app.page.keyboard.type(' # mine');
    await kept('compose.yaml');
    await row('logo.bin')
      .click()
      .catch(() => {});
    await app.files.getByRole('button', { name: 'src', exact: true }).click();
    await app.files.getByRole('button', { name: /^app\.ts/ }).click();
    await expect(app.tab('compose.yaml')).toBeVisible();
    await expect(app.tab('app.ts')).toBeVisible();
    await looked('app.ts');

    // A file that is open already is shown, and stays what it was.
    await row('README.md').click();
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await kept('README.md');
    await looked('app.ts');

    // After the page is loaded anew the tabs are the same, the looked-at one still looked at.
    const before = await tabs.allTextContents();
    await app.page.reload();
    await expect(tabs).toHaveText(before);
    await looked('app.ts');
    await kept('README.md');
  });

  test('G-33 the changed files are shown as one list or as a tree of their folders, which fold; the choice is kept', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    for (const file of ['app/api/v1/operations.py', 'app/api/v1/wallets.py', 'app/schemas.py', 'main.py']) {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeIn(folder, file, 'x = 1\n');
    }
    await app.files.getByRole('button', { name: /^Changed/ }).click();
    // The rows of the list that is shown: the tree of all files stays behind it, out of sight.
    const rows = app.files.locator('.tree-row:visible .label');
    const as = app.files.getByRole('group', { name: 'Show the changed files as' });

    // As it comes: one list, each file with its whole path.
    await expect(as.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveText(['app/api/v1/operations.py', 'app/api/v1/wallets.py', 'app/schemas.py', 'main.py']);

    // As a tree: folders first, a folder with one folder in it on one row, files by their names.
    await as.getByRole('button', { name: 'Tree' }).click();
    await expect(rows).toHaveText(['app', 'api/v1', 'operations.py', 'wallets.py', 'schemas.py', 'main.py']);
    // A folder folds, and with it what is in it; the files beside it stay.
    const inner = app.files.getByRole('button', { name: 'api/v1', exact: true });
    await expect(inner).toHaveAttribute('aria-expanded', 'true');
    await inner.click();
    await expect(inner).toHaveAttribute('aria-expanded', 'false');
    await expect(rows).toHaveText(['app', 'api/v1', 'schemas.py', 'main.py']);
    // A file opens from the tree as it does from the list.
    await app.files.getByRole('button', { name: /^schemas\.py/ }).click();
    await expect(app.tab('schemas.py')).toHaveAttribute('aria-selected', 'true');

    // The choice is kept, and so is what was folded, when the list is left and come back to.
    await app.files.getByRole('button', { name: 'All', exact: true }).click();
    await app.files.getByRole('button', { name: /^Changed/ }).click();
    await expect(as.getByRole('button', { name: 'Tree' })).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveText(['app', 'api/v1', 'schemas.py', 'main.py']);
    await app.page.reload();
    await app.files.getByRole('button', { name: /^Changed/ }).click();
    await expect(as.getByRole('button', { name: 'Tree' })).toHaveAttribute('aria-pressed', 'true');
    await expect(rows.first()).toHaveText('app');

    // Back to the list.
    await as.getByRole('button', { name: 'List' }).click();
    await expect(rows.first()).toHaveText('app/api/v1/operations.py');
  });

  test('G-35 the key opens again the tab that was closed last, one after another, and so does the menu of a tab', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const tabs = app.page.getByRole('group', { name: 'Open files' }).getByRole('tab');
    await app.openFile('README.md');
    await app.openFile('package.json');
    await app.openFile('compose.yaml');
    // Nothing was closed yet: the menu says so, and the key does nothing.
    await app.tab('README.md').click({ button: 'right' });
    await expect(app.page.getByRole('menuitem', { name: 'Open the closed tab again' })).toBeDisabled();
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.press('ControlOrMeta+Shift+KeyT');
    await expect(tabs).toHaveText(['README.md', 'package.json', 'compose.yaml']);

    await app.page.getByRole('button', { name: 'Close package.json' }).click();
    await app.page.getByRole('button', { name: 'Close README.md' }).click();
    await expect(tabs).toHaveText(['compose.yaml']);
    // The one closed last comes back first, in front, with the keyboard in its code.
    await app.editor.click();
    await app.page.keyboard.press('ControlOrMeta+Shift+KeyT');
    await expect(tabs).toHaveText(['compose.yaml', 'README.md']);
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('# Shop');
    await expect(app.editor).toBeFocused();
    // Then the one before it, from the menu of a tab.
    await app.tab('README.md').click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Open the closed tab again' }).click();
    await expect(tabs).toHaveText(['compose.yaml', 'README.md', 'package.json']);
    await expect(app.editor).toContainText('"name"');
    // No more to bring back.
    await app.page.keyboard.press('ControlOrMeta+Shift+KeyT');
    await expect(tabs).toHaveCount(3);

    // From another view of the task the key leads to the code, and from a terminal it is not typed into the shell.
    await app.page.getByRole('button', { name: 'Close compose.yaml' }).click();
    await app.showView('Changes');
    await app.page.keyboard.press('ControlOrMeta+Shift+KeyT');
    await expect(app.tab('compose.yaml')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('services');
  });

  test('G-36 a file of SQLite opens like any file and shows its tables and their rows; a file that is not text and not a database says so', async ({
    app,
    project,
  }) => {
    const shop = await project();
    execFileSync('sqlite3', [
      path.join(shop.dir, 'finance.db'),
      "create table wallet (id integer primary key, name text not null, balance numeric default 0); insert into wallet (name, balance) values ('cash', 120.5), ('card', 4000); create table operation (id integer primary key, wallet_id integer, amount numeric);",
    ]);
    execFileSync('git', ['add', '-A'], { cwd: shop.dir });
    execFileSync('git', ['commit', '-q', '-m', 'A database'], { cwd: shop.dir });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile('finance.db');
    const database = app.page.getByRole('region', { name: 'The database finance.db' });
    await expect(database).toContainText('A database of SQLite with 2 tables. It is only read here.');
    const tables = database.getByRole('list', { name: 'Tables' }).getByRole('button');
    await expect(tables).toHaveText(['operation3', 'wallet3']);
    // The first table is on show, without rows; the other has two.
    await expect(tables.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(database).toContainText('No rows.');
    await tables.nth(1).click();
    await expect(database).toContainText('2 rows.');
    const rows = database.getByRole('region', { name: 'Rows of wallet' });
    await expect(rows.getByRole('columnheader')).toHaveText(['id', 'name', 'balance']);
    await expect(rows.getByRole('row').nth(1).getByRole('cell')).toHaveText(['1', 'cash', '120.5']);
    await expect(database).toContainText('name text');

    // Another program writes to it: read again, the new row is there. Nothing here wrote to the file.
    execFileSync('sqlite3', [
      path.join(folder, 'finance.db'),
      "insert into wallet (name, balance) values ('savings', 9)",
    ]);
    await database.getByRole('button', { name: 'Read it again' }).click();
    await expect(database).toContainText('3 rows.');
    // Its tab comes back when the page is loaded again.
    await app.page.reload();
    await expect(app.tab('finance.db')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByRole('region', { name: 'The database finance.db' })).toContainText('with 2 tables');

    // A file that is not text and no database says what it always said.
    await app.openFile('logo.bin');
    await expect(app.page.getByRole('heading', { name: 'This file cannot be shown' })).toBeVisible();
  });

  test('G-34 whole blocks of try are suggested by the first letters of their words, and Tab goes from gap to gap', async ({
    app,
    project,
  }) => {
    const shop = withFiles(await project(), {
      'Wallet.java': 'class Wallet {\n  void pay() {\n\n  }\n  void close() {\n\n  }\n}\n',
    });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile('Wallet.java');
    const offered = app.page.locator('.cm-tooltip-autocomplete li');
    const typeOn = async (number: number, text: string) => {
      await app.editor
        .locator('.cm-line')
        .nth(number - 1)
        .click();
      await app.page.keyboard.type(text);
    };

    // The first letters of "try", "catch" and "finally" find the block with all three, and nothing else.
    await typeOn(3, 'trcfin');
    await expect(offered).toHaveText([/^try \/ catch \/ finally/]);
    // Taken, it is written out whole, indented as the file is. (The editor ignores a key that comes
    // in the instant the list appears.)
    await app.page.waitForTimeout(200);
    await app.page.keyboard.press('Tab');
    await expect(offered).toHaveCount(0);
    await expect(app.editor).toContainText('} catch (Exception e) {');
    await expect(app.editor).toContainText('} finally {');
    // The caret stands in the first gap, and Tab goes on to the next: the kind of error, then its name.
    await app.page.keyboard.type('pay();');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('IllegalStateException');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('refused');
    await expect(app.editor).toContainText('pay();');
    await expect(app.editor).toContainText('} catch (IllegalStateException refused) {');
    await app.page.keyboard.press('Escape');

    // "tryca" finds the blocks that catch; "trfin" the ones that end with finally.
    await typeOn(13, 'tryca');
    await expect(offered).toHaveText([/^try \/ catch/, /^try \/ catch \/ finally/]);
    await app.page.keyboard.press('Escape');
    for (let back = 0; back < 5; back++) await app.page.keyboard.press('Backspace');
    await app.page.keyboard.type('trfin');
    // The one that only ends comes first; the one with all three has those letters too.
    await expect(offered).toHaveText([/^try \/ finally/, /^try \/ catch \/ finally/]);
    await app.page.waitForTimeout(200);
    await app.page.keyboard.press('Tab');
    await expect(app.editor).toContainText('} finally {');
    await expect(app.editor.getByText('} finally {')).toHaveCount(2);
  });

  test('G-22 tabs of files with one name write their folder in front, and a tab says its whole path in a tip of its own', async ({
    app,
    project,
    browserName,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    for (const [file, text] of [
      ['app/api/v1/wallets.py', 'ROUTES = []\n'],
      ['app/service/wallets.py', 'BALANCE = {}\n'],
    ]) {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeIn(folder, file, text);
    }
    const tabs = app.page.getByRole('tab');

    // One file of that name: its tab says the name and nothing else.
    await app.openFile('app/api/v1/wallets.py');
    await expect(tabs).toHaveText(['wallets.py']);
    // A second one: both say the folder, as little of it as tells them apart; other tabs stay as they are.
    await app.files.getByRole('button', { name: 'service', exact: true }).click();
    await app.files
      .locator('[data-folder="app/service"]')
      .getByRole('button', { name: /^wallets\.py/ })
      .dblclick();
    await app.openFile('README.md');
    await expect(tabs).toHaveText(['v1/wallets.py', 'service/wallets.py', 'README.md']);
    await expect(app.page.getByRole('button', { name: 'Close app/service/wallets.py' })).toBeVisible();

    // The icon and the name stand in one row, in the middle of the tab.
    const row = await tabs.first().evaluate((tab) => {
      const middle = (el: Element) => {
        const box = el.getBoundingClientRect();
        return box.top + box.height / 2;
      };
      const [icon, name] = [tab.querySelector('.file-icon')!, tab.querySelector(':scope > span:not(.file-icon-wrap)')!];
      return {
        apart: Math.abs(middle(icon) - middle(name)),
        gap: name.getBoundingClientRect().left - icon.getBoundingClientRect().right,
      };
    });
    expect(row.apart).toBeLessThanOrEqual(1.5);
    expect(row.gap).toBeGreaterThanOrEqual(4);

    // The pointer rests on a tab: the whole path shows under it, in letters larger than the tab's, and goes with the pointer.
    const tip = app.page.getByRole('tooltip');
    await expect(tip).toHaveCount(0);
    await tabs.nth(1).hover();
    await expect(tip).toHaveText('app/service/wallets.py');
    expect(await tip.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14);
    const [under, tab] = [await tip.boundingBox(), await tabs.nth(1).boundingBox()];
    expect(under!.y).toBeGreaterThanOrEqual(tab!.y + tab!.height);
    await app.page.mouse.move(700, 500);
    await expect(tip).toHaveCount(0);
    // Reached with the keyboard, a tab says it at once; one of the two closed, the other needs no folder.
    // Safari goes from button to button with Option held.
    const next = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
    await tabs.first().focus();
    await app.page.keyboard.press(`Shift+${next}`);
    await app.page.keyboard.press(next);
    await expect(tip).toHaveText('app/api/v1/wallets.py');
    await app.page.getByRole('button', { name: 'Close app/service/wallets.py' }).click();
    await expect(tabs).toHaveText(['wallets.py', 'README.md']);
  });
});

test.describe('Who wrote which line, Keep and Undo', () => {
  test('H-01 H-04 H-09 the lines of the agent are marked until Keep; the tree and "Changed" show the file', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');

    // The tree and the list of changed files name who changed the file.
    await app.files.getByRole('button', { name: 'src', exact: true }).click();
    await app.files.getByRole('button', { name: 'middleware', exact: true }).click();
    const inTree = app.files.getByRole('button', { name: /^rateLimit\.ts/ });
    await expect(inTree.getByRole('img', { name: 'Changed by Practice agent' })).toBeVisible();
    const changed = app.files.getByRole('button', { name: /^Changed/ });
    await expect(changed).toHaveText('Changed 1');
    await changed.click();
    const listed = app.files.getByRole('button', { name: new RegExp(`^${DEMO_FILE}`) });
    await expect(listed.getByRole('img', { name: 'Changed by Practice agent' })).toBeVisible();

    await listed.click();
    const banner = app.page.locator('.banner.review');
    await expect(banner).toContainText(REVIEW_BANNER);
    await expect(agentBadge(app)).toHaveText('Pr');
    await expect(app.editor.locator('.cm-line-agent')).toHaveText(AGENT_LINE);

    await banner.getByRole('button', { name: 'Keep' }).click();
    await expect(banner).toBeHidden();
    await expect(agentBadge(app)).toHaveCount(0);
    await expect(app.editor.locator('.cm-line-agent')).toHaveCount(0);
    await expect(changed).toHaveText('Changed');
    await expect(app.files.getByText('Nothing has changed since your last review.')).toBeVisible();
    // Keeping accepts the lines; it does not change the file.
    expect(readIn(folder, DEMO_FILE)).toContain(AGENT_LINE);

    // The marks are gone for good.
    await app.page.reload();
    await expect(app.editor).toContainText(AGENT_LINE);
    await expect(banner).toBeHidden();
    await expect(agentBadge(app)).toHaveCount(0);
  });

  test('H-05 H-06 Undo takes back the lines of the agent and leaves your own line next to them', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    const banner = app.page.locator('.banner.review');
    await expect(banner).toBeVisible();

    // A line of your own right above the agent's line.
    await app.typeAtEndOf('windowMs', ' // mine');
    const undo = banner.getByRole('button', { name: 'Undo' });
    await expect(undo).toBeDisabled();
    await expect(undo).toHaveAttribute('title', 'Save your own edits first');
    await app.saveWithKeyboard();
    await expect(app.editor.locator('.cm-line-you')).toHaveText('  windowMs: 60 * 1000, // mine');
    await expect(app.editor.locator('.cm-line-agent')).toHaveText(AGENT_LINE);
    await expect(yourBadge(app)).toBeVisible();
    await expect(agentBadge(app)).toBeVisible();

    await undo.click();
    await expect(banner).toBeHidden();
    await expect(app.editor).toContainText('limit: 5,');
    await expect(app.editor).toContainText('1000, // mine');
    await expect(app.editor.locator('.cm-line-agent')).toHaveCount(0);
    await expect(app.editor.locator('.cm-line-you')).toHaveText('  windowMs: 60 * 1000, // mine');
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // mine'));
  });

  test('H-07 Undo of a file the agent made removes the file', async ({ app, project }) => {
    const shop = await project({ withoutDemoFile: true });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the project'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Write the notes');
    await expect(app.answers.last()).toHaveText('Done. I changed NOTES.md. One file changed.');
    expect(readIn(folder, 'NOTES.md')).toBe('Notes from the practice agent.\n');

    // The new file shows up in the tree by itself.
    await app.files.getByRole('button', { name: /^NOTES\.md/ }).click();
    await expect(app.editor).toContainText('Notes from the practice agent.');
    const banner = app.page.locator('.banner.review');
    await banner.getByRole('button', { name: 'Undo' }).click();
    await expect(app.tab('NOTES.md')).toBeHidden();
    await expect(app.files.getByRole('button', { name: /^NOTES\.md/ })).toBeHidden();
    expect(existsSync(path.join(folder, 'NOTES.md'))).toBe(false);
    await expect(app.files.getByRole('button', { name: /^Changed/ })).toHaveText('Changed');
  });

  test('H-10 committing the whole file takes its marks away', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    const banner = app.page.locator('.banner.review');
    await expect(banner).toBeVisible();

    await app.showView('Changes');
    await app.commit('Take the limit from config');
    await app.showView('Code');
    await expect(banner).toBeHidden();
    await expect(app.editor.locator('.cm-line-agent')).toHaveCount(0);
    await expect(app.files.getByRole('button', { name: /^Changed/ })).toHaveText('Changed');
  });

  test('H-11 in a folder without git the first edit of the agent is not marked', async ({ app, project }) => {
    const plain = await project({ name: 'plain', git: false });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    await expect(app.editor).toContainText(AGENT_LINE);
    // A known limit: without git there is nothing to compare the first edit with.
    await expect(app.page.locator('.banner.review')).toBeHidden();
    await expect(app.files.getByRole('button', { name: /^Changed/ })).toHaveText('Changed');
  });
});

/** Every file under a folder, with its path from there. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** The copies of unsaved files the core keeps, read straight from its data folder. */
function copiesIn(core: Core): { path: string; text: string }[] {
  return filesUnder(path.join(core.dataDir, 'unsaved'))
    .filter((file) => path.basename(path.dirname(file)) === 'files' && file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(file, 'utf8')) as { path: string; text: string })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The tabs the core keeps for the one task of a test. */
function layoutIn(core: Core): { current?: string; bottom?: string; tabs?: { path: string; top: number }[] } | null {
  const file = filesUnder(path.join(core.dataDir, 'unsaved')).find((one) => one.endsWith('layout.json'));
  return file ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

function gitStatus(folder: string): string {
  return execFileSync('git', ['status', '--porcelain'], { cwd: folder, encoding: 'utf8' });
}

/**
 * The editor goes away, window and all, and is started again: `quit` the way a person quits it
 * (it has handed over everything by then), `kill` without a word, as a crash would. `meanwhile`
 * happens while it is gone. Returns the window of the editor started again, on the same task.
 */
async function closeAndOpenAgain(app: App, taskId: string, how: 'quit' | 'kill', meanwhile?: () => void, bare = false) {
  const context = app.page.context();
  if (how === 'kill') await app.core.kill();
  await app.page.close();
  if (how === 'quit') await app.core.stop();
  meanwhile?.();
  await app.core.startAgain();
  const again = new App(await context.newPage(), app.core);
  const uncaught: string[] = [];
  again.page.on('pageerror', (error) => uncaught.push(error.stack || error.message));
  // The app's window opens on the core's bare address; a browser on the address it was left at.
  if (bare) await again.page.goto(`${app.core.url}/`);
  else await again.openTask(taskId);
  return { again, uncaught };
}

const statusPlace = (app: App) => app.page.getByText(/^Line \d+, column \d+$/);
const unsavedDot = (app: App, fileName: string) => app.tab(fileName).getByRole('img', { name: 'not saved' });

test.describe('What was typed and not saved outlives the editor', () => {
  // Each of these stops or kills the core, so each gets a core of its own.
  test.use({ freshCore: true });

  test('G-25 after a quit the task opens as it was left: tabs, unsaved text, caret, scroll and the panel; typing goes on in place', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const statusBefore = gitStatus(folder);
    const long = Array.from({ length: 300 }, (_, n) => `export const line${n + 1} = ${n + 1};`).join('\n') + '\n';
    writeIn(folder, 'src/long.ts', long);

    // A long file scrolled to its end, with the caret left at its top. The scroll is set on the editor's
    // own scroller: a wheel turned by the test does not reach the bottom in every engine (WebKit on Linux).
    // The editor learns the height of lines it has not drawn yet as it scrolls, so it may take two goes.
    await app.openFile('src/long.ts');
    const scroller = app.page.locator('.editor .cm-scroller');
    await expect(async () => {
      await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
      await expect(app.editor.getByText('export const line300 = 300;')).toBeInViewport({ timeout: 1000 });
    }).toPass();
    await app.openFile('README.md');
    await app.openFile(DEMO_FILE);
    await app.openFile(APP_FILE);
    await app.typeAtEndOf('return [...orders];', ' // listed');
    await app.tab('rateLimit.ts').click();
    await app.typeAtEndOf('windowMs', ' // mine');
    await app.openBottom('Problems');
    const place = await statusPlace(app).textContent();
    expect(place).toBe('Line 2, column 31');

    // A moment later the core keeps it all, and nothing of it is in the project or its git.
    await expect.poll(() => copiesIn(app.core).map((copy) => copy.path)).toEqual([APP_FILE, DEMO_FILE]);
    await expect.poll(() => layoutIn(app.core)?.bottom).toBe('problems');
    expect(layoutIn(app.core)?.current).toBe(DEMO_FILE);
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    expect(gitStatus(folder)).toBe(statusBefore + '?? src/long.ts\n');
    expect(filesUnder(folder).filter((file) => file.includes('unsaved'))).toEqual([]);

    // The first line in view of the long file, as it was left.
    const top = layoutIn(app.core)?.tabs?.find((tab) => tab.path === 'src/long.ts')?.top ?? 0;
    expect(top).toBeGreaterThan(200);
    const { again, uncaught } = await closeAndOpenAgain(app, taskId, 'quit');
    const tabs = again.page.getByRole('group', { name: 'Open files' }).getByRole('tab');
    await expect(tabs).toHaveText(['long.ts', 'README.md', 'rateLimit.ts', 'app.ts']);
    await expect(again.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(again.editor).toContainText('1000, // mine');
    await expect(again.notSaved).toBeVisible();
    await expect(unsavedDot(again, 'rateLimit.ts')).toBeVisible();
    await expect(unsavedDot(again, 'app.ts')).toBeVisible();
    await expect(unsavedDot(again, 'README.md')).toBeHidden();
    await expect(statusPlace(again)).toHaveText(place!);
    await expect(again.bottom.getByRole('button', { name: /^Problems/ })).toHaveAttribute('aria-pressed', 'true');
    // The lines typed are marked as the user's, as they were before.
    await expect(yourBadge(again)).toHaveCount(1);

    // Typing goes on where the caret was left.
    await again.editor.focus();
    await again.page.keyboard.type(' and more');
    await expect(again.editor).toContainText('1000, // mine and more');
    await again.saveWithKeyboard();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // mine and more'));
    // The saved file needs no copy any more; the other one still has its own.
    await expect.poll(() => copiesIn(app.core).map((copy) => copy.path)).toEqual([APP_FILE]);

    await again.tab('app.ts').click();
    await expect(again.editor).toContainText('return [...orders]; // listed');
    await again.tab('long.ts').click();
    await expect(again.editor.getByText(`export const line${top} = ${top};`, { exact: true })).toBeInViewport();
    await expect(again.editor.getByText('export const line1 = 1;', { exact: true })).not.toBeInViewport();
    expect(uncaught).toEqual([]);
  });

  test('G-26 the editor killed in the middle of typing keeps what was typed up to a moment before', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // first');
    await expect.poll(() => copiesIn(app.core)[0]?.text ?? '').toContain('// first');

    // Typing goes on, and the editor is killed, window and all, before the next copy is due.
    // The window goes in the middle of it, so the typing is cut short: that is not a failure.
    const typing = app.page.keyboard.type(' and then a few more words', { delay: 60 }).catch(() => {});
    await app.page.waitForTimeout(300);
    const { again, uncaught } = await closeAndOpenAgain(app, taskId, 'kill');
    await typing;

    await expect(again.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(again.editor).toContainText('1000, // first');
    await expect(again.notSaved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    expect(uncaught).toEqual([]);
  });

  test('G-27 a file changed on disk while the editor was closed asks whose version to keep and writes over nothing', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect.poll(() => copiesIn(app.core).length).toBe(1);

    // A pull, another editor or an agent changes the file while the editor is closed.
    const outside = DEMO_TEXT.replace('limit: 5,', 'limit: 50,');
    const { again, uncaught } = await closeAndOpenAgain(app, taskId, 'quit', () => writeIn(folder, DEMO_FILE, outside));

    const banner = again.page.getByRole('alert').filter({ hasText: 'changed on disk' });
    await expect(banner).toContainText('rateLimit.ts changed on disk while you were editing it.');
    await expect(again.editor).toContainText('1000, // mine');
    await expect(again.notSaved).toBeVisible();
    // A save is refused: what is on disk stays until the user says whose version to keep.
    await again.editor.focus();
    await again.page.keyboard.press('ControlOrMeta+s');
    await expect(again.notSaved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(outside);

    await banner.getByRole('button', { name: 'Keep mine' }).click();
    await expect(banner).toBeHidden();
    await again.editor.focus();
    await again.saveWithKeyboard();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // mine'));
    await expect.poll(() => copiesIn(app.core)).toEqual([]);
    expect(uncaught).toEqual([]);
  });

  test('G-27 the version on disk can be taken instead, and then the unsaved text is given up', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect.poll(() => copiesIn(app.core).length).toBe(1);
    const outside = DEMO_TEXT.replace('limit: 5,', 'limit: 50,');
    const { again } = await closeAndOpenAgain(app, taskId, 'kill', () => writeIn(folder, DEMO_FILE, outside));

    const banner = again.page.getByRole('alert').filter({ hasText: 'changed on disk' });
    await banner.getByRole('button', { name: 'Load the version on disk' }).click();
    await expect(banner).toBeHidden();
    await expect(again.editor).toContainText('limit: 50,');
    await expect(again.editor).not.toContainText('// mine');
    await expect(again.saved).toBeVisible();
    await expect.poll(() => copiesIn(app.core)).toEqual([]);
    expect(readIn(folder, DEMO_FILE)).toBe(outside);
  });

  test('G-28 a file deleted while the editor was closed shows the unsaved text and can be saved again, folder and all', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect.poll(() => copiesIn(app.core).length).toBe(1);

    const { again, uncaught } = await closeAndOpenAgain(app, taskId, 'quit', () =>
      rmSync(path.join(folder, 'src/middleware'), { recursive: true }),
    );
    const banner = again.page.getByRole('alert').filter({ hasText: 'not on disk any more' });
    await expect(banner).toContainText('rateLimit.ts is not on disk any more. What you typed in it is still here.');
    await expect(again.editor).toContainText('1000, // mine');
    await expect(again.notSaved).toBeVisible();

    await banner.getByRole('button', { name: 'Save it again' }).click();
    await expect(banner).toBeHidden();
    await expect(again.saved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT.replace('1000,', '1000, // mine'));
    await expect.poll(() => copiesIn(app.core)).toEqual([]);
    expect(uncaught).toEqual([]);
  });

  test('G-29 unsaved edits given up from the tab are gone for good, also after a restart', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect.poll(() => copiesIn(app.core).length).toBe(1);

    await app.tab('rateLimit.ts').click({ button: 'right' });
    await app.page.getByRole('menu').getByRole('menuitem', { name: 'Discard unsaved edits', exact: true }).click();
    await expect(app.editor).not.toContainText('// mine');
    await expect(app.saved).toBeVisible();
    await expect.poll(() => copiesIn(app.core)).toEqual([]);

    const { again } = await closeAndOpenAgain(app, taskId, 'quit');
    await expect(again.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(again.editor).toContainText('windowMs: 60 * 1000,');
    await expect(again.editor).not.toContainText('// mine');
    await expect(again.saved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
  });

  test('G-29 a file deleted from the tree takes its unsaved text with it: nothing of it comes back at the next start', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect.poll(() => copiesIn(app.core).length).toBe(1);

    await app.files.getByRole('button', { name: `Delete ${DEMO_FILE}` }).click();
    await app.files.getByRole('button', { name: `Really delete ${DEMO_FILE}?` }).click();
    await expect(app.tab('rateLimit.ts')).toHaveCount(0);
    await expect.poll(() => copiesIn(app.core)).toEqual([]);

    const { again } = await closeAndOpenAgain(app, taskId, 'quit');
    await expect(again.files.getByRole('button', { name: /^README\.md/ })).toBeVisible();
    await expect(again.tab('rateLimit.ts')).toHaveCount(0);
    await expect(again.page.getByRole('alert').filter({ hasText: 'not on disk any more' })).toHaveCount(0);
  });

  test('G-31 the window of the app opens on the task and the view it was left on, not on Home', async ({
    app,
    project,
  }) => {
    // The mark the app leaves on its window before the page loads (see crates/shell/src/window.rs).
    await app.page.context().addInitScript(() => {
      (window as unknown as { __AE_SHELL__: unknown }).__AE_SHELL__ = Object.freeze({ key: 'not-the-real-key' });
    });
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs', ' // mine');
    await expect.poll(() => copiesIn(app.core).length).toBe(1);
    // A view that leaves the unsaved text as it is (Changes and Plan save it first, to read what changed).
    await app.showView('Checks');

    const { again, uncaught } = await closeAndOpenAgain(app, taskId, 'quit', undefined, true);
    await expect(again.page).toHaveURL(new RegExp(`#/task/${taskId}/checks$`));
    await again.showView('Code');
    await expect(again.editor).toContainText('1000, // mine');
    await expect(again.notSaved).toBeVisible();
    expect(uncaught).toEqual([]);
  });
});
