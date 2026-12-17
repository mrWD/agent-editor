import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_BINARY } from './support/core';
import { writePythonEnv } from './support/standins';
import { APP_FILE, expect, readIn, test, unique, type App, type Project } from './support/fixtures';

/**
 * Language servers in the editor, on the practice language server: the
 * practice agent started with `--lsp`. It serves files that end in
 * `.practice`; it marks every line with FIXME and knows two fixes for it,
 * completes three fixed words, two of which need a `use` line at the top of
 * the file as a name needs its import, knows the word `limits`, and formats
 * by taking spaces off the ends of lines.
 * No real language server is started, and none is installed.
 */

const NOTES = 'notes.practice';
const SERVER_ON = 'Language server on';
const FIXME = 'FIXME: finish this before it ships';
const STOPPED = 'The Practice language server stopped. It starts again with the next file you open.';
const OUTSIDE = 'That is defined outside this task’s folder, so it is not opened here.';

/** A project with files of the practice language in its first commit. */
async function practiceProject(project: () => Promise<Project>, files: Record<string, string>): Promise<Project> {
  const shop = await project();
  for (const [file, text] of Object.entries(files)) shop.write(file, text);
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'Practice files']);
  return shop;
}

/** Starts a task in the project, opens a practice file and waits for its server. */
async function openWithServer(app: App, shop: Project, file = NOTES): Promise<string> {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  await app.openFile(file);
  await expect(serverNote(app, SERVER_ON)).toBeVisible();
  return taskId;
}

/** The few words next to the file's language that say where it stands with its server. */
const serverNote = (app: App, text: string) => app.page.getByText(text, { exact: true });
const underlines = (app: App) => app.editor.locator('.cm-lintRange-error');
const gutterMarks = (app: App) => app.page.locator('.cm-gutter-lint .cm-lint-marker-error');
const problemsTab = (app: App) => app.bottom.getByRole('button', { name: /^Problems/ });
const problems = (app: App) => app.bottom.locator('.problem');
const completions = (app: App) => app.page.locator('.cm-tooltip-autocomplete').getByRole('option');
const openTabs = (app: App) => app.page.getByRole('group', { name: 'Open files' }).getByRole('tab');
/** A line of the code, by its number from 1. */
const line = (app: App, number: number) => app.editor.locator('.cm-line').nth(number - 1);
/** A point inside the first word of a line: lines are as wide as the editor, so their middle is empty space. */
const firstWord = { position: { x: 24, y: 9 } };

/** Takes the first completion with Tab. The editor ignores a key that comes in the instant the list appears. */
async function takeFirstCompletion(app: App) {
  await expect(completions(app).first()).toBeVisible();
  await app.page.waitForTimeout(200);
  await app.page.keyboard.press('Tab');
}

/** The popup with the problem under the pointer or at the caret, and the fixes in it. */
const problemPopup = (app: App) => app.page.locator('.cm-tooltip', { hasText: FIXME });
const fixButton = (app: App, name: string) => app.page.locator('.cm-tooltip').getByRole('button', { name });
const FIX = 'Write DONE in its place';
const FIX_ELSEWHERE = 'Write DONE and note it in TODO.md';
const NOT_HERE =
  'This fix would change other files too. The editor applies a fix to the open file only, so this one cannot be applied here.';

test.describe('Language servers', () => {
  test('LS-01 a problem is underlined, marked next to its line and listed in Problems; fixing it takes all three away', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha\nbeta FIXME gamma\nlast\n' });
    await openWithServer(app, shop);

    await expect(underlines(app)).toHaveText('FIXME');
    await expect(gutterMarks(app)).toHaveCount(1);
    await expect(problemsTab(app)).toHaveText('Problems 1');
    await problemsTab(app).click();
    await expect(problems(app)).toHaveCount(1);
    await expect(problems(app)).toContainText(FIXME);
    await expect(problems(app)).toContainText(`${NOTES}:2`);
    await expect(problems(app)).toContainText('practice');

    // A second one appears while typing, without a save.
    await app.typeAtEndOf('last', ' FIXME too');
    await expect(underlines(app)).toHaveCount(2);
    await expect(problemsTab(app)).toHaveText('Problems 2');
    await expect(problems(app).nth(1)).toContainText(`${NOTES}:3`);
    // A press on a problem puts the caret on it.
    await problems(app).first().click();
    await expect(app.page.getByText('Line 2, column 6', { exact: true })).toBeVisible();

    // Fixing them takes the underline, the mark and the row away.
    await underlines(app).first().dblclick();
    await app.page.keyboard.type('done');
    await expect(underlines(app)).toHaveCount(1);
    await underlines(app).first().dblclick();
    await app.page.keyboard.type('done');
    await expect(underlines(app)).toHaveCount(0);
    await expect(gutterMarks(app)).toHaveCount(0);
    await expect(problemsTab(app)).toHaveText('Problems');
    await expect(problems(app)).toHaveCount(0);
    await expect(app.bottom.getByText(/^No problems are known\./)).toBeVisible();
  });

  test('LS-02 the problems of a file go away when its tab is closed, and come back with it', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, {
      [NOTES]: 'one FIXME\n',
      'more.practice': 'two FIXME\nthree FIXME\n',
    });
    await openWithServer(app, shop);
    await app.openFile('more.practice');
    await expect(problemsTab(app)).toHaveText('Problems 3');
    await problemsTab(app).click();
    await expect(problems(app)).toHaveCount(3);

    // A file behind another tab keeps its problems; a press on one brings the file forward.
    await problems(app)
      .filter({ hasText: `${NOTES}:1` })
      .click();
    await expect(app.tab(NOTES)).toHaveAttribute('aria-selected', 'true');
    await expect(underlines(app)).toHaveText('FIXME');

    await app.page.getByRole('button', { name: 'Close more.practice' }).click();
    await expect(problemsTab(app)).toHaveText('Problems 1');
    await expect(problems(app)).toContainText(`${NOTES}:1`);
    await app.page.getByRole('button', { name: `Close ${NOTES}` }).click();
    await expect(problemsTab(app)).toHaveText('Problems');

    await app.openFile('more.practice');
    await expect(problemsTab(app)).toHaveText('Problems 2');
    await expect(underlines(app)).toHaveCount(2);
  });

  test('LS-03 a completion of the server is offered and taken', async ({ app, project }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha\nbeta\n' });
    await openWithServer(app, shop);

    await app.typeAtEndOf('alpha', ' pra');
    await expect(completions(app)).toHaveCount(3);
    await expect(completions(app)).toContainText(['practiceAlpha', 'practiceBeta', 'practiceGamma']);
    await expect(completions(app).first()).toContainText('practice word');
    // More letters narrow the list down without asking again.
    await app.page.keyboard.type('cticeAl');
    await expect(completions(app)).toHaveCount(1);
    await takeFirstCompletion(app);
    await expect(line(app, 1)).toHaveText('alpha practiceAlpha');
    await expect(completions(app)).toHaveCount(0);

    // Typing is never held up: letters that fit no completion simply stay as typed.
    await app.typeAtEndOf('beta', ' zzz');
    await expect(line(app, 2)).toHaveText('beta zzz');
    await expect(completions(app)).toHaveCount(0);
  });

  test('LS-04 the pointer over a word shows what the server knows about it', async ({ app, project }) => {
    const shop = await practiceProject(project, { [NOTES]: 'limits are set\nnothing here\n' });
    await openWithServer(app, shop);
    const hover = app.page.locator('.cm-lsp-hover');

    await line(app, 1).hover(firstWord);
    await expect(hover).toContainText('How many requests each route allows.');
    // The text is Markdown, shown as it is meant.
    await expect(hover.locator('strong')).toHaveText('limits');

    // The note stands under the word, over the line below: it goes when the pointer leaves both.
    await app.page.mouse.move(2, 2);
    await expect(hover).toBeHidden();
    // A word the server knows nothing about shows nothing.
    await line(app, 2).hover(firstWord);
    await app.page.waitForTimeout(700);
    await expect(hover).toBeHidden();
  });

  test('LS-21 the note over a name stands under it and says where the name is defined: the place is a link, with the line that defines it', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'plain\nlimits are set\n' });
    await openWithServer(app, shop);
    const hover = app.page.locator('.cm-lsp-hover');

    await line(app, 2).hover(firstWord);
    await expect(hover).toContainText('How many requests each route allows.');
    // Under the name: the lines above it, which lead up to it, stay in view.
    const [note, pointed] = [(await hover.boundingBox())!, (await line(app, 2).boundingBox())!];
    expect(note.y).toBeGreaterThan(pointed.y + pointed.height / 2);
    expect(note.y + note.height).toBeGreaterThan(pointed.y + pointed.height);

    // Where it is defined: the file and the line, and what that line says.
    const place = hover.getByRole('link', { name: /^Go to where it is defined: / });
    await expect(place).toHaveText(/config\.ts:1$/);
    await expect(hover.locator('.cm-lsp-line')).toContainText('export const limits');

    // The place is the way there.
    await place.click();
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 14', { exact: true })).toBeVisible();
  });

  test('LS-05 "go to definition" opens the other file at the line; a place outside the task is not opened', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'limits\noutside\nplain\n' });
    await openWithServer(app, shop);

    // With the keyboard: the caret in the word, then F12.
    await line(app, 1).click(firstWord);
    await app.page.keyboard.press('F12');
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 14', { exact: true })).toBeVisible();
    await expect(app.editor).toContainText('export const limits');

    // With the pointer: a press on the word with the command key held.
    await app.page.getByRole('button', { name: 'Close config.ts' }).click();
    await expect(openTabs(app)).toHaveText([NOTES]);
    await line(app, 1).click({ ...firstWord, modifiers: ['ControlOrMeta'] });
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 14', { exact: true })).toBeVisible();

    // A definition outside the task's folder is not opened; a line in the status line says why.
    await app.tab(NOTES).click();
    await line(app, 2).click(firstWord);
    await app.page.keyboard.press('F12');
    await expect(app.page.getByText(OUTSIDE)).toBeVisible();
    await expect(openTabs(app)).toHaveText([NOTES, 'config.ts']);
    await expect(app.tab(NOTES)).toHaveAttribute('aria-selected', 'true');

    // A word with no definition: nothing happens, and the editor is as it was.
    await line(app, 3).click(firstWord);
    await app.page.keyboard.press('F12');
    await app.page.keyboard.type('x');
    await expect(line(app, 3)).toContainText('x');
    await expect(openTabs(app)).toHaveCount(2);
  });

  test('LS-06 saving formats the file; with formatting off for the project the text is left alone', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha\nbeta\n' });
    const taskId = await openWithServer(app, shop);
    const folder = await app.folderOf(taskId);
    const formatting = (state: 'on' | 'off') => app.page.getByRole('button', { name: `Format on save: ${state}` });

    // The practice server formats by taking the spaces off the ends of lines.
    await app.typeAtEndOf('alpha', ' one   ');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toBe('alpha one\nbeta\n');
    await expect.poll(() => app.editor.evaluate((el) => (el as HTMLElement).innerText)).toContain('alpha one\n');
    // The caret is still where the typing ended, and the tidied line is the user's own.
    await app.page.keyboard.type('!');
    await expect(line(app, 1)).toHaveText('alpha one!');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toBe('alpha one!\nbeta\n');

    // Off, for this project: the file is saved exactly as typed.
    await expect(formatting('on')).toHaveAttribute('aria-pressed', 'true');
    await formatting('on').click();
    await expect(formatting('off')).toHaveAttribute('aria-pressed', 'false');
    await app.typeAtEndOf('beta', ' two   ');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toBe('alpha one!\nbeta two   \n');

    // The choice is the core's to keep: it is still there after the page is loaded again.
    await app.page.reload();
    await expect(app.tab(NOTES)).toHaveAttribute('aria-selected', 'true');
    await expect(formatting('off')).toBeVisible();
    await formatting('off').click();
    await expect(formatting('on')).toBeVisible();
    await app.typeAtEndOf('alpha', '  ');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toBe('alpha one!\nbeta two\n');
  });

  test('LS-07 a formatter that fails or is slow does not hold a save back: the file is saved as typed', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, {
      [NOTES]: 'BAD-FORMAT\nkeep\n',
      'slow.practice': 'SLOW-FORMAT\nhold\n',
    });
    const taskId = await openWithServer(app, shop);
    const folder = await app.folderOf(taskId);

    // The practice server refuses to format a file with the word BAD-FORMAT in it.
    await app.typeAtEndOf('keep', ' this   ');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toBe('BAD-FORMAT\nkeep this   \n');

    // And it takes three seconds over a file with SLOW-FORMAT. The save waits about one, then goes ahead.
    await app.openFile('slow.practice');
    await app.typeAtEndOf('hold', ' on   ');
    await app.saveWithKeyboard();
    // Had the save waited for the answer, the spaces would be gone.
    expect(readIn(folder, 'slow.practice')).toBe('SLOW-FORMAT\nhold on   \n');
    // The answer that comes late changes nothing: the text on screen stays as it was saved.
    await app.page.waitForTimeout(2500);
    await expect(app.saved).toBeVisible();
    expect(await line(app, 2).evaluate((el) => el.textContent)).toBe('hold on   ');
  });

  test('LS-08 a server that crashes is said once, the editor goes on working, and the next opened file starts it again', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, {
      [NOTES]: 'alpha FIXME\nbeta\n',
      'more.practice': 'gamma\n',
    });
    const taskId = await openWithServer(app, shop);
    const folder = await app.folderOf(taskId);
    await expect(problemsTab(app)).toHaveText('Problems 1');

    // The practice server ends at once when it reads this word.
    await app.typeAtEndOf('beta', ' CRASH-NOW');
    await expect(app.page.getByText(STOPPED)).toBeVisible();
    await expect(serverNote(app, SERVER_ON)).toBeHidden();
    await expect(serverNote(app, 'Language server stopped')).toBeVisible();
    // What it had found is no longer shown: nobody stands behind it.
    await expect(underlines(app)).toHaveCount(0);
    await expect(problemsTab(app)).toHaveText('Problems');

    // The editor works as it does for a file without a server: typing, saving, the marks of who wrote what.
    await app.page.keyboard.type(' still typing   ');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toBe('alpha FIXME\nbeta CRASH-NOW still typing   \n');
    await expect(app.editor.locator('.cm-line-you')).toHaveCount(1);
    // Nothing starts it again by itself, and nothing is said a second time.
    await app.page.getByRole('button', { name: 'Hide this note' }).click();
    await app.page.keyboard.type('more');
    await app.page.waitForTimeout(600);
    await expect(serverNote(app, SERVER_ON)).toBeHidden();
    await expect(app.page.getByText(STOPPED)).toBeHidden();

    // The word goes, and the next opened file starts the server again, for every open file.
    await line(app, 2).click();
    await app.page.keyboard.press('ControlOrMeta+a');
    await app.page.keyboard.type('alpha FIXME\nbeta\n');
    await app.saveWithKeyboard();
    await app.openFile('more.practice');
    await expect(serverNote(app, SERVER_ON)).toBeVisible();
    await expect(problemsTab(app)).toHaveText('Problems 1');
    await app.tab(NOTES).click();
    await expect(serverNote(app, SERVER_ON)).toBeVisible();
    await expect(underlines(app)).toHaveText('FIXME');
  });

  test('LS-09 a language whose server is not installed says so once; a file of no known language says nothing', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const missing = app.page.getByRole('status').filter({ hasText: 'is not installed' });

    // Markdown has no server in the table: nothing is said, nothing is added.
    await app.openFile('README.md');
    await expect(app.saved).toBeVisible();
    await expect(missing).toBeHidden();
    await expect(app.page.locator('.lsp-state')).toHaveCount(0);

    // The tests have no TypeScript server. The status line says so, with the command that would install it.
    await app.openFile(APP_FILE);
    await expect(missing).toContainText(
      'Errors and completions for TypeScript and JavaScript are off: typescript-language-server is not installed.',
    );
    await expect(missing.locator('code')).toHaveText('npm install -g typescript-language-server typescript');
    await expect(serverNote(app, 'No language server')).toBeVisible();
    // The editor is as it was before language servers: colours, typing, saving, its own completions.
    await expect(app.editor.locator('span', { hasText: /^export$/ }).first()).toBeVisible();
    await app.typeAtEndOf('const orders: Order[] = [];', '\nord');
    await expect(completions(app).filter({ hasText: /^orders$/ })).toBeVisible();
    await app.page.keyboard.press('Escape');
    await app.saveWithKeyboard();
    expect(readIn(folder, APP_FILE)).toContain('const orders: Order[] = [];\nord\n');
    await expect(app.page.locator('.cm-gutter-lint')).toHaveCount(0);

    // Said once: not for the next file of the language, and not after the page is loaded again.
    await missing.getByRole('button', { name: 'Hide this note' }).click();
    await expect(missing).toBeHidden();
    await app.openFile('src/limits/config.ts');
    await expect(app.editor).toContainText('export const limits');
    await app.page.reload();
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('export const limits');
    await expect(missing).toBeHidden();
    // What stays is a few words next to the language, with the command for whoever points at them.
    await expect(serverNote(app, 'No language server')).toHaveAttribute(
      'title',
      /To install it: npm install -g typescript-language-server typescript$/,
    );
  });

  test('LS-15 a server that is installed while its note is on screen is found by itself, and the note goes away', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const missing = app.page.getByRole('status').filter({ hasText: 'is not installed' });
    await app.openFile(APP_FILE);
    await expect(missing).toBeVisible();
    await expect(serverNote(app, 'No language server')).toBeVisible();

    // The user installs it, as the note says, somewhere the editor does not see: here, into the task's own
    // packages. The practice server stands in for the real one.
    const bin = path.join(folder, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    const server = path.join(bin, 'typescript-language-server');
    writeFileSync(server, `#!/bin/sh\nexec "${AGENT_BINARY}" --lsp\n`);
    chmodSync(server, 0o755);

    // Nothing is pressed: the note is gone, and the file has its server.
    await expect(missing).toBeHidden();
    await expect(serverNote(app, 'No language server')).toHaveCount(0);
    await expect(serverNote(app, SERVER_ON)).toBeVisible();
  });

  test('LS-10 leaving the task closes its files in the server, and coming back shows the problems again', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha FIXME\n' });
    const taskId = await openWithServer(app, shop);
    await expect(problemsTab(app)).toHaveText('Problems 1');

    await app.goHome();
    await app.openTask(taskId);
    await expect(app.tab(NOTES)).toHaveAttribute('aria-selected', 'true');
    await expect(serverNote(app, SERVER_ON)).toBeVisible();
    await expect(underlines(app)).toHaveText('FIXME');
    await expect(problemsTab(app)).toHaveText('Problems 1');

    // Archiving the task stops its server; the core then has no server left for it.
    await app.core.request('tasks.archive', { taskId });
    await expect(
      app.core.request('lsp.send', { taskId, language: 'practice', message: { method: 'initialized', params: {} } }),
    ).rejects.toThrow('The language server is not running');
  });
});

/**
 * Asks the practice server of a task about the first word of a file, from a
 * connection of the test's own: another window, as far as the core can tell.
 * The answer is `null` when the server does not have the file open.
 */
async function hoverFromAnotherWindow(app: App, taskId: string, uri: string): Promise<unknown> {
  const socket = new WebSocket(`ws://127.0.0.1:${app.core.port}/ws`);
  const id = `test:${Date.now()}:${Math.random()}`;
  const message = {
    id,
    method: 'textDocument/hover',
    params: { textDocument: { uri }, position: { line: 0, character: 2 } },
  };
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The practice server did not answer')), 5000);
      socket.addEventListener('open', () =>
        socket.send(JSON.stringify({ id: 1, method: 'lsp.send', params: { taskId, language: 'practice', message } })),
      );
      socket.addEventListener('error', () => reject(new Error('The core cannot be reached')));
      socket.addEventListener('message', (received) => {
        if (typeof received.data !== 'string') return;
        const parsed = JSON.parse(received.data) as {
          event?: string;
          data?: { message?: { id?: unknown; result?: unknown } };
        };
        if (parsed.event !== 'lsp.message' || parsed.data?.message?.id !== id) return;
        clearTimeout(timer);
        resolve(parsed.data.message.result ?? null);
      });
    });
  } finally {
    socket.close();
  }
}

test.describe('Language servers and windows', () => {
  test('LS-12 a window that goes away without a word lets go of the files it had open', async ({ app, project }) => {
    const shop = await practiceProject(project, { [NOTES]: 'limits\n' });
    const taskId = await openWithServer(app, shop);
    const started = await app.core.request<{ root: string }>('lsp.start', { taskId, path: NOTES });
    const uri = `${started.root}/${NOTES}`;

    // The server is one for every window: another connection gets an answer about the file this page has open.
    expect(await hoverFromAnotherWindow(app, taskId, uri)).toMatchObject({ contents: { kind: 'markdown' } });

    // The page goes somewhere else, as a closed tab does. Nothing in it gets to say "closed".
    await app.page.goto('about:blank');
    // The core closes the file for it: the server no longer knows the file, and has nothing to say about it.
    await expect.poll(() => hoverFromAnotherWindow(app, taskId, uri)).toBeNull();
  });
});

test.describe('Language servers: imports and quick fixes', () => {
  test('LS-16 a completion brings the line it needs at the top of the file along, sent with it or asked for when it is taken', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha\nbeta\n' });
    await openWithServer(app, shop);

    // `practiceGamma` comes with its `use` line: the word and the line go in as one step.
    await app.typeAtEndOf('beta', ' practiceG');
    await takeFirstCompletion(app);
    await expect(line(app, 1)).toHaveText('use practiceGamma');
    await expect(line(app, 3)).toHaveText('beta practiceGamma');
    await expect(app.page.getByText('Line 3, column 19', { exact: true })).toBeVisible();
    // One step back takes both away again.
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(line(app, 1)).toHaveText('alpha');
    await expect(line(app, 2)).toHaveText('beta practiceG');

    // Taken again, and then once more: the line that is there already is not written twice.
    await app.page.keyboard.press('Control+Space');
    await takeFirstCompletion(app);
    await expect(line(app, 1)).toHaveText('use practiceGamma');
    await app.page.keyboard.type(' practiceG');
    await takeFirstCompletion(app);
    await expect(line(app, 3)).toHaveText('beta practiceGamma practiceGamma');
    await expect(app.editor.locator('.cm-line', { hasText: /^use practiceGamma$/ })).toHaveCount(1);

    // `practiceBeta` says what it needs only when asked for the rest of it: the line follows the word.
    await app.page.keyboard.type(' practiceB');
    await takeFirstCompletion(app);
    await expect(line(app, 1)).toHaveText('use practiceBeta');
    await expect(line(app, 2)).toHaveText('use practiceGamma');
    await expect(line(app, 4)).toHaveText('beta practiceGamma practiceGamma practiceBeta');
    // The caret stays behind the word that was taken, wherever the new line pushed it.
    await app.page.keyboard.type('!');
    await expect(line(app, 4)).toHaveText('beta practiceGamma practiceGamma practiceBeta!');

    // What a completion is about is asked for too, and shown beside the list.
    await app.page.keyboard.type(' practiceAl');
    await expect(completions(app)).toHaveCount(1);
    const about = app.page.locator('.cm-lsp-info');
    await expect(about).toContainText(
      'practiceAlpha is one of the three words the practice language server completes.',
    );
    // It is really to be read: nothing lies over it, and the list does not cut it off.
    await expect
      .poll(() =>
        about.evaluate((info) => {
          const box = info.getBoundingClientRect();
          return info.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        }),
      )
      .toBe(true);
    // A word that needs no line brings none.
    await takeFirstCompletion(app);
    await expect(line(app, 4)).toHaveText('beta practiceGamma practiceGamma practiceBeta! practiceAlpha');
    await expect(app.editor.locator('.cm-line', { hasText: /^use / })).toHaveCount(2);
  });

  test('LS-17 the popup of a problem offers the fixes the server knows; a press applies one to the file; a fix that reaches other files says why it cannot be applied', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha\nbeta FIXME gamma\nlast\n' });
    const taskId = await openWithServer(app, shop);
    const folder = await app.folderOf(taskId);
    await expect(underlines(app)).toHaveText('FIXME');

    await underlines(app).hover();
    await expect(problemPopup(app)).toContainText(FIXME);
    await expect(fixButton(app, FIX)).toBeVisible();
    // The second fix would also write into a file that is not open: it is named, and it is said why it is no button.
    await expect(fixButton(app, FIX_ELSEWHERE)).toHaveCount(0);
    const blocked = problemPopup(app).locator('.cm-fix-blocked');
    await expect(blocked).toContainText(FIX_ELSEWHERE);
    await expect(blocked).toContainText(NOT_HERE);
    // The popup is drawn whole, over whatever is next to the code.
    const whole = await problemPopup(app).evaluate((popup) => {
      const box = popup.getBoundingClientRect();
      const own = (x: number, y: number) => popup.contains(document.elementFromPoint(x, y));
      return (
        box.top >= 0 &&
        box.bottom <= innerHeight &&
        own(box.left + 6, box.top + 6) &&
        own(box.right - 6, box.bottom - 6)
      );
    });
    expect(whole).toBe(true);

    await fixButton(app, FIX).click();
    await expect(line(app, 2)).toHaveText('beta DONE gamma');
    await expect(underlines(app)).toHaveCount(0);
    await expect(problemsTab(app)).toHaveText('Problems');
    await expect(problemPopup(app)).toBeHidden();
    // The fix is an edit like any other: the line is yours, the file waits to be saved, and typing goes on.
    await expect(app.editor.locator('.cm-line-you')).toHaveText('beta DONE gamma');
    await expect(app.notSaved).toBeVisible();
    await app.page.keyboard.type('!');
    await expect(app.editor).toContainText('!');
    await app.saveWithKeyboard();
    expect(readIn(folder, NOTES)).toContain('DONE');
    // Nothing was written anywhere else.
    expect(readIn(folder, 'TODO.md')).toBe('');
  });

  test('LS-18 the keyboard reaches the fixes: a key opens them for the problem at the caret, Enter applies one, Escape closes them', async ({
    app,
    project,
  }) => {
    const shop = await practiceProject(project, { [NOTES]: 'alpha\nbeta FIXME gamma\nlast FIXME\n' });
    await openWithServer(app, shop);
    await expect(underlines(app)).toHaveCount(2);
    const menu = app.page.getByRole('dialog', { name: 'Quick fixes for the problem at the caret' });

    // The caret in the underlined word, then the key.
    await underlines(app).first().click();
    await app.page.keyboard.press('ControlOrMeta+.');
    await expect(menu).toContainText(FIXME);
    await expect(menu.getByRole('button', { name: FIX })).toBeFocused();
    await expect(menu).toContainText(NOT_HERE);
    // Escape closes the menu and gives the keyboard back to the code.
    await app.page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(app.editor).toBeFocused();

    // Opened again, Enter applies the fix that is in focus.
    await app.page.keyboard.press('ControlOrMeta+.');
    await expect(menu.getByRole('button', { name: FIX })).toBeFocused();
    await app.page.keyboard.press('Enter');
    await expect(line(app, 2)).toHaveText('beta DONE gamma');
    await expect(menu).toBeHidden();
    await expect(underlines(app)).toHaveCount(1);
    await expect(app.editor).toBeFocused();

    // The caret anywhere on a line with a problem is enough.
    await app.editor.getByText('last').click();
    await app.page.keyboard.press('Home');
    await app.page.keyboard.press('ControlOrMeta+.');
    await expect(menu.getByRole('button', { name: FIX })).toBeFocused();
    await app.page.keyboard.press('Enter');
    await expect(line(app, 3)).toHaveText('last DONE');
    await expect(problemsTab(app)).toHaveText('Problems');

    // On a line with no problem the key says so, in the status line.
    await app.editor.getByText('alpha').click();
    await app.page.keyboard.press('ControlOrMeta+.');
    await expect(menu).toBeHidden();
    await expect(
      app.page.getByText('There is no problem at the caret to fix. Put the caret on an underlined place first.'),
    ).toBeVisible();
  });
});

test.describe('Language servers: the practice server in place of the TypeScript one', () => {
  test.use({ practiceLspForTs: true });

  test('LS-11 in a TypeScript file the server answers first, and the editor’s own completions are what is left', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(APP_FILE);
    await expect(serverNote(app, SERVER_ON)).toHaveAttribute(
      'title',
      'Errors and completions come from the TypeScript and JavaScript language server.',
    );
    // The colours of the language are still there: a server adds to the editor, it replaces nothing.
    await expect(app.editor.locator('span', { hasText: /^export$/ }).first()).toBeVisible();

    // What the server offers comes first.
    await app.typeAtEndOf('const orders: Order[] = [];', '\npra');
    await expect(completions(app)).toHaveCount(3);
    await expect(completions(app).first()).toContainText('practiceAlpha');
    await takeFirstCompletion(app);
    await expect(line(app, 7)).toHaveText('practiceAlpha');

    // For what the server has nothing, the completions the editor always had are offered: the words of the file.
    await app.page.keyboard.type(';\nord');
    await expect(completions(app).filter({ hasText: /^orders$/ })).toBeVisible();
    await expect(completions(app).filter({ hasText: 'practice' })).toHaveCount(0);
    await app.page.keyboard.press('Escape');

    // A problem in a real kind of file, and the way to a definition in another one.
    await app.page.keyboard.type(' // FIXME');
    await expect(underlines(app)).toHaveText('FIXME');
    await expect(problemsTab(app)).toHaveText('Problems 1');
    await app.saveWithKeyboard();
    expect(readIn(folder, APP_FILE)).toContain('practiceAlpha;\nord // FIXME\n');

    // The caret goes into the word `limits` of the second line: `import { limits } from …`.
    await line(app, 2).click();
    await app.page.keyboard.press('Home');
    for (let step = 0; step < 10; step++) await app.page.keyboard.press('ArrowRight');
    await app.page.keyboard.press('F12');
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 14', { exact: true })).toBeVisible();
  });

  test('LS-26 an abbreviation is offered beside a language server, as the first row, and taken', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(APP_FILE);
    await expect(serverNote(app, SERVER_ON)).toBeVisible();
    await expect(app.editor.locator('span', { hasText: /^export$/ }).first()).toBeVisible();

    // The server knows nothing that fits these letters; the abbreviation is there all the same.
    await app.typeAtEndOf('const orders: Order[] = [];', '\nclg');
    await expect(completions(app).first()).toContainText('console.log();');
    await takeFirstCompletion(app);
    await expect(line(app, 7)).toHaveText('console.log();');
    await app.page.keyboard.type('orders');
    await expect(line(app, 7)).toHaveText('console.log(orders);');
    // What the server offers is still offered for letters of its own.
    await app.page.keyboard.press('End');
    await app.page.keyboard.type('\npra');
    await expect(completions(app).first()).toContainText('practiceAlpha');
  });

  test("LS-27 an abbreviation of one's own stands before the editor's and the server's, and takes the place of the editor's under the same letters", async ({
    app,
    core,
    project,
  }) => {
    await core.request('settings.set', {
      snippets: [{ typed: 'clg', text: "console.info('${1:what}', $0);", language: 'typescript' }],
    });
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(APP_FILE);
    await expect(serverNote(app, SERVER_ON)).toBeVisible();
    await expect(app.editor.locator('span', { hasText: /^export$/ }).first()).toBeVisible();

    await app.typeAtEndOf('const orders: Order[] = [];', '\nclg');
    await expect(completions(app).first()).toContainText("console.info('what', );");
    // The statement the editor has for these letters is not offered beside the user's.
    await expect(completions(app).filter({ hasText: 'console.log();' })).toHaveCount(0);
    await takeFirstCompletion(app);
    await app.page.keyboard.type('orders');
    await app.page.keyboard.press('Tab');
    await app.page.keyboard.type('orders.length');
    await expect(line(app, 7)).toHaveText("console.info('orders', orders.length);");
  });
});

/** Where the environment of a project keeps what is installed in it. */
const PACKAGES = 'venv/lib/python3.12/site-packages';

/**
 * A project on FastAPI, as far as the names go: an environment (out of git, as environments are)
 * that holds a FastAPI cut down to a few modules and the Starlette it passes names on from, a
 * package of the project's own, and a `main.py` that imports `FastAPI` and nothing else.
 */
async function fastApiProject(project: () => Promise<Project>, main: string): Promise<Project> {
  const shop = await project();
  shop.write('.gitignore', 'node_modules/\nignored.log\nvenv/\n');
  shop.write('main.py', main);
  shop.write('app/__init__.py', '');
  shop.write('app/models.py', 'class Order: ...\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'The app']);
  writePythonEnv(shop.dir);
  const installed: Record<string, string> = {
    'fastapi/__init__.py':
      'from .applications import FastAPI as FastAPI\nfrom .routing import APIRouter as APIRouter\n',
    'fastapi/applications.py': 'class FastAPI: ...\n',
    'fastapi/routing.py': 'class APIRoute: ...\n\n\nclass APIRouter: ...\n\n\nclass _APIRouteLike: ...\n',
    'fastapi/staticfiles.py': 'from starlette.staticfiles import StaticFiles as StaticFiles  # noqa\n',
    // A private module: what it holds is nobody's to import.
    'fastapi/_compat.py': 'class StaticFilesCompat: ...\n',
    'starlette/__init__.py': '',
    'starlette/staticfiles.py': 'class StaticFiles: ...\n',
  };
  for (const [file, text] of Object.entries(installed)) shop.write(`${PACKAGES}/${file}`, text);
  return shop;
}

/** The suggestions that bring an import along. */
const imports = (app: App) => completions(app).filter({ hasText: 'Auto-import from' });

test.describe('Language servers: the practice server in place of the Python one', () => {
  test.use({ practiceLspForPy: true });

  test('LS-19 a Python file is checked with the project’s environment, and one made while the file is open is used at once', async ({
    app,
    project,
  }) => {
    // A project with no environment yet, as one is before `python -m venv venv`. Environments stay out of git,
    // so the task's own copy never has one: it is looked for in the project's folder too.
    const shop = await project();
    shop.write('.gitignore', 'node_modules/\nignored.log\nvenv/\n');
    shop.write('main.py', 'from sqlalchemy import create_engine\n\nengine = create_engine("sqlite://")\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'The app']);
    await app.openHome();
    await app.createTask({ text: unique('Describe the app'), folder: shop.dir });
    await app.openFile('main.py');

    // The first Python on PATH knows nothing of the package, and the note next to the file says which Python it is.
    const note = app.page.locator('.tabs .lsp-state');
    await expect(note).toHaveText(/^Language server on · (Python on PATH|no Python found)$/);
    await expect(note).toHaveAttribute('title', /The project has no environment \(\.venv or venv\)/);
    await expect(underlines(app)).toHaveText('sqlalchemy');
    await problemsTab(app).click();
    await expect(problems(app)).toContainText('Import "sqlalchemy" could not be resolved');

    // `python -m venv venv` and `pip install sqlalchemy`, outside the editor, while the file is open.
    shop.write('venv/pyvenv.cfg', 'home = /usr/bin\nversion = 3.12.11\n');
    shop.write('venv/lib/python3.12/site-packages/sqlalchemy/__init__.py', 'def create_engine(url): ...\n');
    const python = path.join(shop.dir, 'venv', 'bin', 'python');
    mkdirSync(path.dirname(python), { recursive: true });
    writeFileSync(python, '#!/bin/sh\nexit 0\n');
    chmodSync(python, 0o755);

    // Within seconds the server works with it, with no reload and no press: the import is found.
    await expect(note).toHaveText('Language server on · venv', { timeout: 15_000 });
    await expect(note).toHaveAttribute(
      'title',
      `Errors and completions come from the Python language server. It uses the Python of venv in the project’s folder, 3.12.11: ${python}.`,
    );
    await expect(underlines(app)).toHaveCount(0);
    await expect(problemsTab(app)).toHaveText('Problems');
    // The file is still edited with the server: a problem typed now is underlined.
    await app.typeAtEndOf('engine = create_engine("sqlite://")', '\nimport fastapi');
    await expect(underlines(app)).toHaveText('fastapi');
  });
  test('LS-23 a module of Python that the file does not import yet is offered by name, and taking it writes the import', async ({
    app,
    project,
  }) => {
    // An environment with a package in it that no file of the project imports yet.
    const shop = await project();
    shop.write('.gitignore', 'node_modules/\nignored.log\nvenv/\n');
    shop.write('tests/conftest.py', 'import os\nfrom app import db\n\n\ndef client():\n    yield 1\n');
    shop.write('app/__init__.py', 'db = None\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'The tests']);
    shop.write('venv/pyvenv.cfg', 'home = /usr/bin\nversion = 3.12.11\n');
    shop.write('venv/lib/python3.12/site-packages/pytest/__init__.py', 'def fixture(*args, **kwargs): ...\n');
    shop.write('venv/lib/python3.12/site-packages/_pytest/__init__.py', '');
    const python = path.join(shop.dir, 'venv', 'bin', 'python');
    mkdirSync(path.dirname(python), { recursive: true });
    writeFileSync(python, '#!/bin/sh\nexit 0\n');
    chmodSync(python, 0o755);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile('tests/conftest.py');
    await expect(app.page.locator('.tabs .lsp-state')).toHaveText('Language server on · venv', { timeout: 15_000 });

    // The server does not know the module: nothing imports it. The editor offers it all the same, and says what taking it does.
    await app.editor.getByText('def client():').click();
    await app.page.keyboard.press('Home');
    await app.page.keyboard.type('@pyt');
    const offered = completions(app).filter({ hasText: 'pytest' });
    await expect(offered).toHaveText(/pytest.*Auto-import/);
    // Its private twin, and what the file imports already, are not offered that way.
    await expect(completions(app).filter({ hasText: '_pytest' })).toHaveCount(0);
    await app.page.waitForTimeout(250);
    await offered.click();
    await expect(app.editor).toContainText('@pytest');
    await app.page.keyboard.type('.fixture()');
    await app.page.keyboard.press('Enter');
    await app.saveWithKeyboard();
    // The import stands under the imports the file had, and the name where it was typed.
    expect(readIn(folder, 'tests/conftest.py')).toBe(
      'import os\nfrom app import db\nimport pytest\n\n\n@pytest.fixture()\ndef client():\n    yield 1\n',
    );

    // Imported now, it is not offered to be imported a second time.
    await app.page.keyboard.press('ControlOrMeta+End');
    await app.page.keyboard.type('\npyt');
    await expect(completions(app).filter({ hasText: 'Auto-import' }).filter({ hasText: 'pytest' })).toHaveCount(0);
  });

  test('LS-24 a name of an installed package that the file does not import yet is offered with its module, and taking it writes the import', async ({
    app,
    project,
  }) => {
    const shop = await fastApiProject(project, 'from fastapi import FastAPI\n\napp = FastAPI()\n');
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the app'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile('main.py');
    await expect(app.page.locator('.tabs .lsp-state')).toHaveText('Language server on · venv', { timeout: 15_000 });
    /** Takes a suggestion with the pointer. The editor ignores a press that comes in the instant the list appears. */
    const take = async (row: ReturnType<typeof imports>) => {
      await app.page.waitForTimeout(250);
      await row.click();
    };

    // The server knows nothing of the name: no file imports its module. The editor offers it, once, from the
    // package the project uses: not from Starlette, which defines it, and not from a private module.
    await app.typeAtEndOf('app = FastAPI()', '\nfiles = StaticFi');
    await expect(imports(app)).toHaveText([/^StaticFiles\s*Auto-import from fastapi\.staticfiles$/]);
    await take(imports(app));
    // The name where it was typed, and its import on a line of its own under the import the file had.
    await expect(line(app, 2)).toHaveText('from fastapi.staticfiles import StaticFiles');
    await expect(line(app, 5)).toHaveText('files = StaticFiles');
    // One step back takes both away.
    await app.page.keyboard.press('ControlOrMeta+z');
    await expect(line(app, 2)).toHaveText('');
    await expect(line(app, 4)).toHaveText('files = StaticFi');
    await app.page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(line(app, 5)).toHaveText('files = StaticFiles');

    // A name that two modules have is offered once for each, and what the top of the package passes on comes first.
    await app.page.keyboard.type('\nrouter = APIRou');
    await expect(imports(app)).toHaveText([
      /^APIRouter\s*Auto-import from fastapi$/,
      /^APIRoute\s*Auto-import from fastapi\.routing$/,
      /^APIRouter\s*Auto-import from fastapi\.routing$/,
    ]);
    // Taken from the module the file imports from already, it joins that line.
    await take(imports(app).first());
    await expect(line(app, 1)).toHaveText('from fastapi import FastAPI, APIRouter');
    await expect(line(app, 6)).toHaveText('router = APIRouter');
    await expect(app.editor.locator('.cm-line', { hasText: /^from fastapi import/ })).toHaveCount(1);

    // The project's own modules are listed too.
    await app.page.keyboard.type('\norder = Ord');
    await expect(imports(app)).toHaveText([/^Order\s*Auto-import from app\.models$/]);
    await take(imports(app));
    await expect(line(app, 3)).toHaveText('from app.models import Order');

    // A name the file imports now is not offered a second time, from any module: its neighbour still is.
    await app.page.keyboard.type('\nroute = APIRou');
    await expect(imports(app)).toHaveText([/^APIRoute\s*Auto-import from fastapi\.routing$/]);
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.type('te');

    // `pip install orders`, outside the editor, while the file is open: its names are offered without a restart.
    shop.write(`${PACKAGES}/orders-1.0.dist-info/REQUESTED`, '');
    shop.write(`${PACKAGES}/orders/__init__.py`, 'class Invoice: ...\n');
    await app.page.keyboard.type('\nbill = Invoi');
    const later = imports(app).filter({ hasText: 'Invoice' });
    await expect(async () => {
      // The list is asked for with a letter that is typed, so the last one is typed again.
      await app.page.keyboard.press('Backspace');
      await app.page.keyboard.type('i');
      await expect(later).toHaveText(/^Invoice\s*Auto-import from orders$/, { timeout: 1000 });
    }).toPass({ timeout: 30_000 });
    await take(later);

    await app.saveWithKeyboard();
    expect(readIn(folder, 'main.py')).toBe(
      [
        'from fastapi import FastAPI, APIRouter',
        'from fastapi.staticfiles import StaticFiles',
        'from app.models import Order',
        'from orders import Invoice',
        '',
        'app = FastAPI()',
        'files = StaticFiles',
        'router = APIRouter',
        'order = Order',
        'route = APIRoute',
        'bill = Invoice',
        '',
      ].join('\n'),
    );
  });

  test('LS-25 a name the server calls unknown has a fix that imports it, one for each module that has the name', async ({
    app,
    project,
  }) => {
    const shop = await fastApiProject(
      project,
      'from fastapi import FastAPI\nimport nowhere\n\napp = FastAPI()\napp.mount("/static", StaticFiles(directory="static"))\nrouter = APIRouter()\n',
    );
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the app'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile('main.py');
    await expect(app.page.locator('.tabs .lsp-state')).toHaveText('Language server on · venv', { timeout: 15_000 });
    await expect(underlines(app)).toHaveText(['nowhere', 'StaticFiles', 'APIRouter']);
    const fix = (name: string) => app.page.locator('.cm-tooltip').getByRole('button', { name, exact: true });

    // The popup of the unknown name offers to import it from the package the project uses, and from nowhere else.
    await underlines(app).nth(1).hover();
    const popup = app.page.locator('.cm-tooltip', { hasText: '"StaticFiles" is not defined' });
    await expect(fix('Import StaticFiles from fastapi.staticfiles')).toBeVisible();
    await expect(popup.getByRole('button')).toHaveCount(1);
    await fix('Import StaticFiles from fastapi.staticfiles').click();
    await expect(line(app, 3)).toHaveText('from fastapi.staticfiles import StaticFiles');
    await expect(underlines(app)).toHaveText(['nowhere', 'APIRouter']);
    await expect(popup).toBeHidden();

    // From the keyboard: a name two modules have has two fixes, and the first joins the import the file has.
    const menu = app.page.getByRole('dialog', { name: 'Quick fixes for the problem at the caret' });
    await underlines(app).nth(1).click();
    await app.page.keyboard.press('ControlOrMeta+.');
    await expect(menu.getByRole('button')).toHaveText([
      'Import APIRouter from fastapi',
      'Import APIRouter from fastapi.routing',
    ]);
    await expect(menu.getByRole('button').first()).toBeFocused();
    await app.page.keyboard.press('Enter');
    await expect(line(app, 1)).toHaveText('from fastapi import FastAPI, APIRouter');
    await expect(underlines(app)).toHaveText(['nowhere']);
    await expect(app.editor).toBeFocused();

    // A problem that is no unknown name has no such fix.
    await underlines(app).click();
    await app.page.keyboard.press('ControlOrMeta+.');
    await expect(menu).toContainText('Import "nowhere" could not be resolved');
    await expect(menu).toContainText('No quick fix is known for this problem.');
    await app.page.keyboard.press('Escape');

    await app.saveWithKeyboard();
    expect(readIn(folder, 'main.py')).toBe(
      'from fastapi import FastAPI, APIRouter\nimport nowhere\nfrom fastapi.staticfiles import StaticFiles\n\napp = FastAPI()\napp.mount("/static", StaticFiles(directory="static"))\nrouter = APIRouter()\n',
    );
  });
});
