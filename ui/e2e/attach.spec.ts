import { rmSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { AGENT_BINARY } from './support/core';
import {
  AGENT,
  APP_FILE,
  DEMO_FILE,
  expect,
  readIn,
  test,
  unique,
  writeIn,
  type App,
  type Project,
} from './support/fixtures';

/**
 * What goes with a message besides pictures: a file or a folder of the
 * project, a file from the computer, long text that was pasted, what the
 * editor knows (the problems, what a terminal printed, the changes so far),
 * a commit, and the agent's own commands. The practice agent says back what
 * it was given, so each test reads off its answer how the thing arrived.
 */

/** What waits above the message box, and what a sent message carried. */
const waiting = (app: App) => app.conversation.getByRole('list', { name: 'Goes with your message', exact: true });
const sent = (app: App) => app.conversation.getByRole('list', { name: 'Sent with this message', exact: true });
const waitingPictures = (app: App) =>
  app.conversation.getByRole('list', { name: 'Pictures that go with your message' });
/** The list "@" and "/" open over the message box. */
const list = (app: App) => app.conversation.getByRole('listbox');
const options = (app: App) => list(app).getByRole('option');
const attach = (app: App) => app.conversation.getByRole('button', { name: 'Attach', exact: true });
const menu = (app: App) => app.page.getByRole('menu');
const item = (app: App, name: string | RegExp) =>
  menu(app).getByRole('menuitem', typeof name === 'string' ? { name, exact: true } : { name });
/** What could not be added, said next to what waits. */
const refusal = (app: App) => app.conversation.getByRole('alert');
const rightClick = (target: Locator, position?: { x: number; y: number }) =>
  target.click({ button: 'right', position });
const treeRow = (app: App, name: string) =>
  app.files.getByRole('button', { name: new RegExp(`^${name.replace(/[.]/g, '\\.')}`) });

/** The open menu as a line of text: the names of its items, with "|" for a separator. */
async function shape(app: App): Promise<string> {
  await expect(menu(app)).toBeVisible();
  const rows = await menu(app)
    .locator('.menu-label, [role="separator"]')
    .evaluateAll((all) => all.map((el) => (el.getAttribute('role') === 'separator' ? '|' : (el.textContent ?? ''))));
  return rows.join(' ');
}

/** The smallest PNG there is: one transparent pixel, 70 bytes. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
/** A PDF in all but length: bytes that are no text. */
const PDF = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00, 0x01, 0x02, 0xff, 0xfe]);
const NOTES = 'five a minute\nis the limit\n';
const notes = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(NOTES) };
const pdf = { name: 'spec.pdf', mimeType: 'application/pdf', buffer: PDF };
const png = { name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from(PIXEL, 'base64') };

/** Picks files in the dialog "A file from your computer…" opens. */
async function pickFiles(app: App, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  await attach(app).click();
  const dialog = app.page.waitForEvent('filechooser');
  await item(app, 'A file from your computer…').click();
  await (await dialog).setFiles(files);
}

/** Pastes into the message box, or drops onto it, the way the browser tells a page about it. */
async function give(
  app: App,
  how: 'paste' | 'drop',
  what: { text?: string; file?: { name: string; type: string; base64: string } },
): Promise<boolean> {
  return app.messageBox.evaluate(
    (box, [how, text, file]) => {
      const carried = new DataTransfer();
      if (text !== null) carried.setData('text/plain', text);
      if (file) {
        const bytes = Uint8Array.from(atob(file.base64), (letter) => letter.charCodeAt(0));
        carried.items.add(new File([bytes], file.name, { type: file.type }));
      }
      const event =
        how === 'drop'
          ? new DragEvent('drop', { dataTransfer: carried, bubbles: true, cancelable: true })
          : new ClipboardEvent('paste', { clipboardData: carried, bubbles: true, cancelable: true });
      box.dispatchEvent(event);
      // Whether the page took it for itself, instead of leaving it to the box.
      return event.defaultPrevented;
    },
    [how, what.text ?? null, what.file ?? null] as const,
  );
}

async function taskIn(app: App, project: () => Promise<Project>, text = 'Describe the limiter') {
  const shop = await project();
  await app.openHome();
  const taskId = await app.createTask({ text: unique(text), folder: shop.dir });
  return { shop, taskId, folder: await app.folderOf(taskId) };
}

/** What a message of the task's history carried, as the core keeps it. */
async function attachedOf(app: App, taskId: string): Promise<Record<string, unknown>[]> {
  const { events } = await app.core.request<{ events: { type: string; attached?: Record<string, unknown>[] }[] }>(
    'tasks.history',
    { taskId },
  );
  return events.filter((event) => event.type === 'user_message').at(-1)?.attached ?? [];
}

test.describe('What goes with a message', () => {
  test('AT-01 one button adds files from the computer; they wait above the box, go with the message and open from the conversation', async ({
    app,
    project,
  }) => {
    const { taskId } = await taskIn(app, project);

    // The button opens a menu of the editor's own. What cannot be added yet says what it waits for.
    await expect(attach(app)).toHaveAttribute('aria-haspopup', 'menu');
    await expect(attach(app)).toHaveAttribute('aria-expanded', 'false');
    await attach(app).click();
    await expect(menu(app)).toHaveAccessibleName('Add to your message');
    await expect(attach(app)).toHaveAttribute('aria-expanded', 'true');
    expect(await shape(app)).toBe(
      'A file or folder of the project… A file from your computer… | All the problems the editor shows What the terminal printed | The changes so far A commit…',
    );
    await expect(item(app, 'All the problems the editor shows')).toHaveAccessibleDescription(
      'The editor shows no problems',
    );
    await expect(item(app, 'What the terminal printed')).toHaveAccessibleDescription(
      'No terminal of this task has been opened',
    );
    await app.page.keyboard.press('Escape');
    await expect(menu(app)).toBeHidden();
    await expect(attach(app)).toBeFocused();

    // A text file, a PDF, a picture and one file too many, all from the dialog. The picture goes where pictures go.
    await pickFiles(app, [notes, pdf, png, { name: 'extra.bin', mimeType: '', buffer: Buffer.from([0, 1, 2]) }]);
    await expect(waiting(app).getByRole('listitem')).toHaveText([
      'notes.txt27 bytes×',
      'spec.pdf14 bytes×',
      'extra.bin3 bytes×',
    ]);
    await expect(waitingPictures(app).getByRole('listitem')).toHaveText(['shot.png70 bytes×']);
    await waiting(app).getByRole('button', { name: 'Leave extra.bin out' }).click();
    await expect(waiting(app).getByRole('listitem')).toHaveCount(2);

    // What cannot go is refused in words, and what waits stays.
    await pickFiles(app, [{ name: 'nothing.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
    await expect(refusal(app)).toHaveText('nothing.txt is empty.');
    await pickFiles(app, [{ name: 'huge.bin', mimeType: '', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) }]);
    await expect(refusal(app)).toHaveText('huge.bin is larger than 5 MB.');
    await pickFiles(app, [{ name: 'memo.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF') }]);
    await expect(refusal(app)).toHaveText(
      `${AGENT} does not take sound. Say it in words, or hand the task to an agent that does.`,
    );
    await expect(waiting(app).getByRole('listitem')).toHaveCount(2);

    // It all goes with the message. This agent takes no text beside a message, so the text is written
    // into it; the PDF is kept by the core and the agent is pointed at the copy, which is there.
    await app.messageBox.fill('What is this about?');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      'I see one picture: image/png, 70 bytes. I was given: text in the message called notes.txt, 26 bytes; a link to spec.pdf, 14 bytes (a file that is there). Nothing was changed.',
    );
    await expect(waiting(app)).toBeHidden();
    await expect(refusal(app)).toBeHidden();
    await expect(app.messageBox).toHaveValue('');

    // The conversation names what went along, and each kept file opens from it: text as plain text
    // whatever it holds, anything else only to be saved.
    await expect(sent(app).getByRole('listitem')).toHaveText(['notes.txt27 bytes', 'spec.pdf14 bytes']);
    const links = sent(app).getByRole('link');
    await expect(links).toHaveCount(2);
    for (const link of await links.all()) {
      await expect(link).toHaveAttribute('href', new RegExp(`^/api/attached/${taskId}/[0-9a-f-]+$`));
      await expect(link).toHaveAttribute('target', '_blank');
    }
    const fetched = async (name: string) =>
      app.page.request.get(`${app.core.url}${await sent(app).getByRole('link', { name }).getAttribute('href')}`);
    const text = await fetched('notes.txt');
    expect(text.headers()['content-type']).toBe('text/plain; charset=utf-8');
    expect(text.headers()['x-content-type-options']).toBe('nosniff');
    expect(await text.text()).toBe(NOTES);
    const file = await fetched('spec.pdf');
    expect(file.headers()['content-type']).toBe('application/octet-stream');
    expect(file.headers()['content-disposition']).toBe("attachment; filename*=UTF-8''spec.pdf");
    expect(Buffer.compare(await file.body(), PDF)).toBe(0);

    // The event of the conversation holds names and sizes, not the files.
    const kept = await attachedOf(app, taskId);
    expect(kept.map((one) => [one.kind, one.name, one.sent, one.size])).toEqual([
      ['file', 'notes.txt', 'inline', 27],
      ['file', 'spec.pdf', 'link', 14],
    ]);

    // After the page is loaded again it is all still there: kept by the core, not by the window.
    await app.page.reload();
    await expect(sent(app).getByRole('listitem')).toHaveText(['notes.txt27 bytes', 'spec.pdf14 bytes']);
  });

  test('AT-02 "@" in the message box finds files and folders of the project; the keyboard takes one, and Escape leaves the text alone', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    const answers = await app.answers.count();
    const box = app.messageBox;

    // A word that begins with "@" opens the list over the box; the keyboard stays in the box.
    await box.click();
    await app.page.keyboard.type('Compare @rateL');
    await expect(list(app)).toHaveAccessibleName('Files, folders and more to add to your message');
    await expect(options(app).first()).toHaveText('rateLimit.tssrc/middleware');
    await expect(options(app).first()).toHaveAttribute('aria-selected', 'true');
    await expect(box).toBeFocused();
    await expect(box).toHaveAttribute('aria-activedescendant', (await options(app).first().getAttribute('id'))!);
    await expect(box).toHaveAttribute('aria-controls', (await list(app).getAttribute('id'))!);

    // Enter takes the line and does not send: the word is gone from the text, the file waits above the box.
    await app.page.keyboard.press('Enter');
    await expect(list(app)).toBeHidden();
    await expect(box).toHaveValue('Compare ');
    await expect(waiting(app).getByRole('listitem')).toHaveText([`${DEMO_FILE}×`]);
    await expect(app.answers).toHaveCount(answers);
    await expect(box).not.toHaveAttribute('aria-activedescendant');

    // A folder is found by its name; the arrows move through the list, round its ends, and Tab takes too.
    await app.page.keyboard.type('with @middle');
    await expect(options(app).first()).toHaveText('middlewaresrc/middleware/');
    await app.page.keyboard.press('ArrowDown');
    await expect(options(app).nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(options(app).first()).toHaveAttribute('aria-selected', 'false');
    await app.page.keyboard.press('ArrowUp');
    await app.page.keyboard.press('ArrowUp');
    await expect(options(app).last()).toHaveAttribute('aria-selected', 'true');
    await app.page.keyboard.press('ArrowDown');
    await expect(options(app).first()).toHaveAttribute('aria-selected', 'true');
    await app.page.keyboard.press('Tab');
    await expect(box).toHaveValue('Compare with ');
    await expect(box).toBeFocused();
    await expect(waiting(app).getByRole('listitem')).toHaveText([`${DEMO_FILE}×`, 'src/middlewarefolder×']);
    // The same file a second time is still one file.
    await app.page.keyboard.type('@rateL');
    await expect(options(app).first()).toHaveText('rateLimit.tssrc/middleware');
    await app.page.keyboard.press('Enter');
    await expect(waiting(app).getByRole('listitem')).toHaveCount(2);

    // Escape closes the list and leaves the text as it is; the word can then be typed to its end,
    // and Enter sends. An "@" inside a word or an address opens nothing.
    await box.fill('');
    await app.page.keyboard.type('ask @rea');
    await expect(list(app)).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(list(app)).toBeHidden();
    await expect(box).toHaveValue('ask @rea');
    await app.page.keyboard.type('dme');
    await expect(list(app)).toBeHidden();
    await app.page.keyboard.type(' or mail me@example.com');
    await expect(list(app)).toBeHidden();
    await expect(box).toHaveValue('ask @readme or mail me@example.com');

    // With nothing typed after it, "@" offers what the editor itself can add. What cannot be added says why.
    await box.fill('');
    await app.page.keyboard.type('@');
    await expect(options(app)).toHaveText([
      'Problemswhat the editor shows as wrong',
      'Terminalwhat the terminal printed last',
      'Changeswhat this task changed so far',
    ]);
    await app.page.keyboard.type('ch');
    await expect(options(app).first()).toHaveText('Changeswhat this task changed so far');
    await app.page.keyboard.press('Enter');
    await expect(refusal(app)).toHaveText('Nothing has changed in this task so far.');
    await expect(box).toHaveValue('');

    // The pointer takes a line as well, and the keyboard is still in the box after it.
    await app.page.keyboard.type('@readme');
    await options(app).filter({ hasText: 'README.md' }).click();
    await expect(waiting(app).getByRole('listitem')).toHaveText([
      `${DEMO_FILE}×`,
      'src/middlewarefolder×',
      'README.md×',
    ]);
    await expect(box).toBeFocused();
    await expect(refusal(app)).toBeHidden();

    // "A file or folder of the project…" in the menu of the button is the same list.
    await attach(app).click();
    await item(app, 'A file or folder of the project…').click();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('@');
    await expect(list(app)).toBeVisible();
    await app.page.keyboard.press('Escape');
    await box.fill('What are these?');

    // The agent is pointed at each where it is in the task's folder; nothing is copied.
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      /^I was given: a link to src\/middleware\/rateLimit\.ts, \d+ bytes \(a file that is there\); a link to src\/middleware \(a folder that is there\); a link to README\.md, \d+ bytes \(a file that is there\)\. Nothing was changed\.$/,
    );
    await expect(sent(app).getByRole('listitem')).toHaveText([DEMO_FILE, 'src/middlewarefolder', 'README.md']);
    // A file that went along opens in the editor from the conversation.
    await sent(app).getByRole('button', { name: DEMO_FILE }).click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
  });

  test('AT-03 a long paste waits above the box instead of filling it, and can be put into the box after all', async ({
    app,
    project,
    browserName,
  }) => {
    // Firefox gives a made-up paste nothing to carry.
    test.skip(browserName === 'firefox', 'a paste cannot be made up in Firefox');
    const { taskId } = await taskIn(app, project);
    const long = Array.from({ length: 60 }, (_, n) => `line ${n + 1} of the log`).join('\n');

    // A few words are left to the box, as ever.
    expect(await give(app, 'paste', { text: 'a few words' })).toBe(false);
    await expect(waiting(app)).toBeHidden();

    // Sixty lines become a thing of their own, which says how long it is.
    expect(await give(app, 'paste', { text: long })).toBe(true);
    await expect(waiting(app).getByRole('listitem')).toHaveText(['Pasted text60 linesPut it into the box×']);
    await expect(app.messageBox).toHaveValue('');
    // So does one long line.
    expect(await give(app, 'paste', { text: 'x'.repeat(2001) })).toBe(true);
    await expect(waiting(app).getByRole('listitem')).toHaveCount(2);
    await waiting(app).getByRole('button', { name: 'Leave Pasted text out' }).last().click();

    // It can be had as plain text in the box after all.
    await app.messageBox.fill('Before it');
    await waiting(app).getByRole('button', { name: 'Put it into the box' }).click();
    await expect(waiting(app)).toBeHidden();
    await expect(app.messageBox).toHaveValue(`Before it\n${long}`);

    // Left as a thing of its own, it goes the way a text file goes, and the conversation says how long it was.
    await app.messageBox.fill('');
    await give(app, 'paste', { text: long });
    await app.messageBox.fill('What went wrong here?');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      `I was given: text in the message called Pasted text, ${long.length} bytes. Nothing was changed.`,
    );
    await expect(sent(app).getByRole('listitem')).toHaveText(['Pasted text60 lines']);
    await expect(app.messages.last()).toHaveText('What went wrong here?');
    const href = await sent(app).getByRole('link', { name: 'Pasted text' }).getAttribute('href');
    expect(await (await app.page.request.get(`${app.core.url}${href}`)).text()).toBe(long);
    expect((await attachedOf(app, taskId))[0]).toMatchObject({
      kind: 'text',
      what: 'pasted',
      lines: 60,
      sent: 'inline',
    });
  });

  test('AT-04 a file that is pasted or dropped goes with the message; what waits survives a look at another task and a message that did not go', async ({
    app,
    project,
    browserName,
  }) => {
    const { taskId, folder } = await taskIn(app, project);
    const how = browserName === 'firefox' ? 'drop' : 'paste';
    const asFile = (name: string, type: string, bytes: Buffer) => ({ name, type, base64: bytes.toString('base64') });

    // A file dropped anywhere on the box goes into the message; so does one that is pasted.
    expect(await give(app, 'drop', { file: asFile('spec.pdf', 'application/pdf', PDF) })).toBe(true);
    expect(await give(app, how, { file: asFile('notes.txt', 'text/plain', Buffer.from(NOTES)) })).toBe(true);
    // A picture keeps its own short way: it is shown as a picture.
    expect(await give(app, how, { file: asFile('shot.png', 'image/png', Buffer.from(PIXEL, 'base64')) })).toBe(true);
    await expect(waiting(app).getByRole('listitem')).toHaveText(['spec.pdf14 bytes×', 'notes.txt27 bytes×']);
    await expect(waitingPictures(app).getByRole('listitem')).toHaveText(['shot.png70 bytes×']);

    // Let go anywhere else, a file is refused for the whole window: it must not take the editor's place.
    const stray = await app.page.evaluate(() => {
      const carried = new DataTransfer();
      carried.items.add(new File(['x'], 'stray.txt', { type: 'text/plain' }));
      const event = new DragEvent('drop', { dataTransfer: carried, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(stray).toBe(true);
    await expect(waiting(app).getByRole('listitem')).toHaveCount(2);

    // A file of the project is added too. It will be deleted behind the editor's back.
    await app.messageBox.click();
    await app.page.keyboard.type('@readme');
    await expect(options(app).first()).toHaveText('README.md');
    await app.page.keyboard.press('Enter');
    await expect(waiting(app).getByRole('listitem')).toHaveCount(3);

    // Another task has a box of its own; back here everything waits as it was left.
    await app.goHome();
    await app.createTask({ text: unique('Another task'), folder: (await project()).dir });
    await expect(waiting(app)).toBeHidden();
    await expect(waitingPictures(app)).toBeHidden();
    await app.openTask(taskId);
    await expect(waiting(app).getByRole('listitem')).toHaveText([
      'spec.pdf14 bytes×',
      'notes.txt27 bytes×',
      'README.md×',
    ]);
    await expect(waitingPictures(app).getByRole('listitem')).toHaveCount(1);

    // The core checks everything again. A message it refuses is not sent, and everything is back in the box.
    rmSync(path.join(folder, 'README.md'));
    await app.messageBox.fill('Look at these');
    const answers = await app.answers.count();
    await app.sendButton.click();
    await expect(refusal(app)).toHaveText(
      "There is no `README.md` in the task's folder. It may have been moved or deleted: leave it out.",
    );
    await expect(waiting(app).getByRole('listitem')).toHaveCount(3);
    await expect(waitingPictures(app).getByRole('listitem')).toHaveCount(1);
    await expect(app.messageBox).toHaveValue('Look at these');
    await expect(app.answers).toHaveCount(answers);

    // Without the file that is gone, it goes.
    await waiting(app).getByRole('button', { name: 'Leave README.md out' }).click();
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      'I see one picture: image/png, 70 bytes. I was given: text in the message called notes.txt, 26 bytes; a link to spec.pdf, 14 bytes (a file that is there). Nothing was changed.',
    );
  });

  test('AT-05 what the editor knows goes along: the problems, what a terminal printed, the changes so far and a commit', async ({
    app,
    project,
  }) => {
    // A file of the practice language: its server marks every line that says FIXME.
    const shop = await project();
    shop.write('notes.practice', 'first\nFIXME one\nFIXME two\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Practice files']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile('notes.practice');
    await expect(app.bottom.getByRole('button', { name: /^Problems/ })).toHaveText('Problems 2');
    await app.openTerminal();
    await app.runInTerminal('echo attached-$((6*7))');
    await expect(app.terminal).toContainText('attached-42');
    writeIn(folder, 'NEW.md', 'brand new\n');

    // The menu now names the file in front and the terminal that is open.
    await attach(app).click();
    expect(await shape(app)).toBe(
      'A file or folder of the project… A file from your computer… | The problems of notes.practice All the problems the editor shows What Terminal printed | The changes so far A commit…',
    );
    await item(app, 'The problems of notes.practice').click();
    await expect(waiting(app).getByRole('listitem')).toHaveText(['Problems of notes.practice2 problems×']);
    await attach(app).click();
    await item(app, 'What Terminal printed').click();
    await expect(waiting(app).getByRole('listitem').nth(1)).toHaveText(/^Output of Terminal\d+ lines?×$/);
    await attach(app).click();
    await item(app, 'The changes so far').click();
    await expect(waiting(app).getByRole('listitem').nth(2)).toHaveText('Changes so far1 file×');

    // A commit is picked from the newest ones the task stands on: a second menu in place of the first.
    await attach(app).focus();
    await app.page.keyboard.press('Enter');
    await expect(menu(app)).toHaveAccessibleName('Add to your message');
    await app.page.keyboard.press('End');
    await expect(item(app, 'A commit…')).toBeFocused();
    await app.page.keyboard.press('Enter');
    await expect(menu(app)).toHaveAccessibleName('Commits of this task');
    // Opened from the keyboard, the first of them has the keyboard at once.
    await expect(item(app, /Practice files$/)).toBeFocused();
    await app.page.keyboard.press('Enter');
    await expect(menu(app)).toBeHidden();
    await expect(waiting(app).getByRole('listitem').nth(3)).toHaveText(/^Commit [0-9a-f]{7,}Practice files×$/);

    // All of it is text to this agent, written into the message under its name; the commit is named in words.
    await app.messageBox.fill('What is wrong here?');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      /^I was given: text in the message called Problems of notes\.practice, \d+ bytes; text in the message called Output of Terminal, \d+ bytes; text in the message called Changes so far, \d+ bytes\. Nothing was changed\.$/,
    );
    const kept = await attachedOf(app, taskId);
    expect(kept.map((one) => [one.kind, one.what ?? one.subject])).toEqual([
      ['text', 'problems'],
      ['text', 'terminal'],
      ['text', 'changes'],
      ['commit', 'Practice files'],
    ]);

    // What was sent can be read again from the conversation, as it was at the moment it was added.
    const read = async (name: string) =>
      (
        await app.page.request.get(
          `${app.core.url}${await sent(app).getByRole('link', { name, exact: true }).getAttribute('href')}`,
        )
      ).text();
    expect(await read('Problems of notes.practice')).toBe(
      'notes.practice:2:1 error: FIXME: finish this before it ships (practice)\nnotes.practice:3:1 error: FIXME: finish this before it ships (practice)',
    );
    expect(await read('Output of Terminal')).toContain('attached-42');
    expect(await read('Changes so far')).toContain('new file, not added to git yet: NEW.md\n+brand new\n');

    // The commit that went along opens in the Changes view.
    await sent(app)
      .getByRole('button', { name: /^Commit / })
      .click();
    await expect(app.page).toHaveURL(/\/changes$/);
    await expect(app.page.getByText('Practice files').first()).toBeVisible();
  });

  test('AT-06 a file, a folder, a tab and a terminal offer themselves in their menus, and a row of the tree is dragged onto the box', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    await app.openFile(APP_FILE);

    // The tree: a file, and a folder.
    await rightClick(treeRow(app, 'README.md'));
    await expect(item(app, 'Add to your message')).toBeVisible();
    await item(app, 'Add to your message').click();
    await rightClick(treeRow(app, 'src'));
    await item(app, 'Add to your message').click();
    // The tab of an open file.
    await rightClick(app.tab('app.ts'));
    expect(await shape(app)).toBe(
      'Save Discard unsaved edits | Copy the path Copy the path from the project | Add to your message | ' +
        'Split to the right Split down Open the closed tab again Close Close the others Close the ones to the right Close the saved ones Close all',
    );
    await item(app, 'Add to your message').click();
    await expect(waiting(app).getByRole('listitem')).toHaveText(['README.md×', 'srcfolder×', `${APP_FILE}×`]);

    // The terminal: what it printed last.
    await app.openTerminal();
    await app.runInTerminal('echo from-the-terminal');
    await expect(app.terminal).toContainText('from-the-terminal');
    await rightClick(app.bottom.locator('.terminal-host').first(), { x: 300, y: 120 });
    await item(app, 'Add the output to your message').click();
    await expect(waiting(app).getByRole('listitem').nth(3)).toHaveText(/^Output of Terminal\d+ lines?×$/);
    for (const name of ['README.md', 'src', APP_FILE]) {
      await waiting(app)
        .getByRole('button', { name: `Leave ${name} out` })
        .click();
    }

    // A row dragged from the tree and let go over the message box is added to the message. Nothing is moved.
    const centre = async (target: Locator) => {
      const box = (await target.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const { mouse } = app.page;
    const drag = async (row: Locator) => {
      const from = await centre(row);
      const to = await centre(app.messageBox);
      await mouse.move(from.x, from.y);
      await mouse.down();
      await mouse.move(from.x + 12, from.y + 12, { steps: 3 });
      await mouse.move(to.x, to.y, { steps: 8 });
    };
    const composer = app.conversation.locator('.composer');
    await drag(treeRow(app, 'package.json'));
    await expect(composer).toHaveClass(/aimed/);
    await mouse.up();
    await expect(composer).not.toHaveClass(/aimed/);
    await expect(waiting(app).getByRole('listitem')).toHaveText([/^Output of Terminal/, 'package.json×']);
    await drag(treeRow(app, 'src'));
    await mouse.up();
    await expect(waiting(app).getByRole('listitem').last()).toHaveText('srcfolder×');
    expect(readIn(folder, 'package.json')).not.toBe('');
    await expect(treeRow(app, 'package.json')).toBeVisible();
    // A drag that is given up over the box adds nothing.
    await drag(treeRow(app, 'README.md'));
    await app.page.keyboard.press('Escape');
    await mouse.up();
    await expect(composer).not.toHaveClass(/aimed/);
    await expect(waiting(app).getByRole('listitem')).toHaveCount(3);

    await app.messageBox.fill('What are these?');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      /^I was given: text in the message called Output of Terminal, \d+ bytes; a link to package\.json, \d+ bytes \(a file that is there\); a link to src \(a folder that is there\)\. Nothing was changed\.$/,
    );
  });

  test('AT-08 "/" in an empty box lists the commands the agent knows; one is taken with the keyboard and reaches the agent as a command', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    const box = app.messageBox;
    await box.click();
    await app.page.keyboard.type('/');
    await expect(list(app)).toHaveAccessibleName(`Commands of ${AGENT}`);
    await expect(options(app)).toHaveText([
      '/explainExplain what a file does Then: a file of the project',
      '/reviewReview the changes so far',
    ]);
    // What is typed narrows the list; the arrows and Enter take a command, and nothing is sent yet.
    await app.page.keyboard.type('re');
    await expect(options(app)).toHaveText(['/reviewReview the changes so far']);
    await app.page.keyboard.press('Backspace');
    await app.page.keyboard.press('Backspace');
    await expect(options(app)).toHaveCount(2);
    const answers = await app.answers.count();
    await app.page.keyboard.press('Enter');
    await expect(list(app)).toBeHidden();
    await expect(box).toHaveValue('/explain ');
    await expect(box).toBeFocused();
    await expect(app.answers).toHaveCount(answers);

    await app.page.keyboard.type(DEMO_FILE);
    await app.page.keyboard.press('Enter');
    await expect(app.answers.last()).toHaveText(
      `That was the command explain, with: ${DEMO_FILE}. Nothing was changed.`,
    );

    // A slash in the middle of a message, or after other words, lists nothing. Escape closes the list for good.
    await app.page.keyboard.type('see src/');
    await expect(list(app)).toBeHidden();
    await box.fill('');
    await app.page.keyboard.type('/');
    await expect(list(app)).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(list(app)).toBeHidden();
    await app.page.keyboard.type('rev');
    await expect(list(app)).toBeHidden();
    await expect(box).toHaveValue('/rev');
  });
});

test.describe('A task worked on by hand and what goes with a message', () => {
  // Home counts the tasks worked on by hand: a core of the test's own keeps this one out of the others' counts.
  test.use({ freshCore: true });

  test('AT-07 a task worked on by hand offers none of it: there is nobody to write to', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: 'No agent: I work by hand' });
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(shop.dir);
    await app.page.getByRole('button', { name: 'Open', exact: true }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    await app.openFile(APP_FILE);

    await expect(app.page.getByRole('button', { name: 'Attach', exact: true })).toBeHidden();
    await rightClick(treeRow(app, 'README.md'));
    expect(await shape(app)).not.toContain('Add to your message');
    await app.page.keyboard.press('Escape');
    await rightClick(app.tab('app.ts'));
    expect(await shape(app)).not.toContain('Add to your message');
    await app.page.keyboard.press('Escape');
    await app.openTerminal();
    await rightClick(app.bottom.locator('.terminal-host').first(), { x: 300, y: 120 });
    expect(await shape(app)).toBe('New terminal | Copy Paste Select all | Clear | Close this terminal');
  });
});

test.describe('What goes with a message can be read and used without a mouse', () => {
  /**
   * What axe finds wrong in the conversation and in an open menu, by the rules the other screens are read
   * by (see `a11y.spec`). The rest of the page is read there, with a core that holds one project.
   */
  async function problemsOn(page: Page): Promise<string[]> {
    let reader = new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .include('.agent-pane')
      .exclude('.xterm');
    if ((await page.locator('.menu').count()) > 0) reader = reader.include('.menu');
    const found = await reader.analyze();
    return found.violations.flatMap((rule) =>
      rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
    );
  }

  for (const theme of ['dark', 'light'] as const) {
    test(`AT-14 the list over the box, what waits, the menu of the button and what was sent pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      await taskIn(app, project);
      await pickFiles(app, [notes, pdf]);
      await app.messageBox.click();
      await app.page.keyboard.type('@rateL');
      await expect(options(app).first()).toBeVisible();
      expect.soft(await problemsOn(app.page), 'The list "@" opens, over what waits').toEqual([]);
      await app.page.keyboard.press('Enter');
      await app.page.keyboard.type('/');
      await expect(list(app)).toHaveAccessibleName(`Commands of ${AGENT}`);
      expect.soft(await problemsOn(app.page), 'The list of commands').toEqual([]);
      await app.page.keyboard.press('Escape');
      await attach(app).click();
      await expect(menu(app)).toBeVisible();
      expect.soft(await problemsOn(app.page), 'The menu of the button').toEqual([]);
      await app.page.keyboard.press('Escape');
      await app.messageBox.fill('What are these?');
      await app.sendButton.click();
      await expect(sent(app).getByRole('listitem')).toHaveCount(3);
      await app.turnEnds();
      expect.soft(await problemsOn(app.page), 'What was sent, in the conversation').toEqual([]);
    });
  }
});

test.describe('An agent that takes everything a message can carry', () => {
  test.use({ freshCore: true });

  test('AT-09 text goes beside the message and sound goes as sound to an agent that says it takes them', async ({
    app,
    core,
    project,
  }) => {
    // The practice agent says at its start what it takes; here it is started to take it all.
    core.env.AE_MOCK_EMBEDDED = '1';
    core.env.AE_MOCK_AUDIO = '1';
    await core.restart();
    const { taskId } = await taskIn(app, project);

    await pickFiles(app, [
      notes,
      { name: 'memo.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF0000WAVE') },
      pdf,
    ]);
    await expect(refusal(app)).toBeHidden();
    await expect(waiting(app).getByRole('listitem')).toHaveText([
      'notes.txt27 bytes×',
      'memo.wav12 bytes×',
      'spec.pdf14 bytes×',
    ]);
    await app.messageBox.fill('Listen, and read');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      'I was given: text beside the message called notes.txt, 27 bytes; sound, audio/wav, 12 bytes; a link to spec.pdf, 14 bytes (a file that is there). Nothing was changed.',
    );
    expect((await attachedOf(app, taskId)).map((one) => one.sent)).toEqual(['embedded', 'audio', 'link']);
  });
});

test.describe('A message as heavy as it may be', () => {
  test.use({ freshCore: true });

  test('AT-15 two files and a picture of nearly five megabytes each go to the agent in one message', async ({
    app,
    project,
  }) => {
    test.slow();
    await taskIn(app, project);
    // Written as text on the way to the core, these are nearly twenty megabytes in one message.
    const heavy = 5 * 1024 * 1024 - 1024;
    await pickFiles(app, [
      { name: 'first.bin', mimeType: '', buffer: Buffer.alloc(heavy) },
      { name: 'second.bin', mimeType: '', buffer: Buffer.alloc(heavy) },
      { name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(heavy, 1) },
    ]);
    await expect(waiting(app).getByRole('listitem')).toHaveText(['first.bin5.0 MB×', 'second.bin5.0 MB×']);
    await expect(waitingPictures(app).getByRole('listitem')).toHaveText(['large.png5.0 MB×']);
    // A third file would be more than all the files of a message may weigh together.
    await pickFiles(app, [{ name: 'third.bin', mimeType: '', buffer: Buffer.alloc(1024 * 1024) }]);
    await expect(refusal(app)).toHaveText(
      'The files of this message would be larger than 10 MB together. Leave one out to make room for third.bin.',
    );

    await app.messageBox.fill('Keep these');
    await app.sendButton.click();
    await expect(app.answers.last()).toHaveText(
      `I see one picture: image/png, ${heavy} bytes. I was given: a link to first.bin, ${heavy} bytes (a file that is there); a link to second.bin, ${heavy} bytes (a file that is there). Nothing was changed.`,
      { timeout: 30_000 },
    );
    await expect(refusal(app)).toBeHidden();
    await expect(sent(app).getByRole('listitem')).toHaveText(['first.bin5.0 MB', 'second.bin5.0 MB']);
  });
});

test.describe('An agent in a terminal and what goes with a message', () => {
  // Its agents count as real ones: a core of the test's own keeps them from the other tests.
  test.use({ freshCore: true });

  test('AT-10 a program in a terminal is told in words where the files are; a picture is refused in words', async ({
    app,
    project,
  }) => {
    // The practice agent in its terminal form, added as an agent of the user's own.
    const name = unique('Liner');
    await app.page.goto(`${app.core.url}/#/settings`);
    await app.page.getByRole('button', { name: 'Add an agent' }).click();
    const form = app.page.getByRole('form', { name: 'A new agent' });
    await form.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
    await form.getByRole('textbox', { name: 'Program' }).fill(AGENT_BINARY);
    await form.getByRole('textbox', { name: 'Arguments, as on a command line' }).fill('--terminal');
    await form.getByRole('checkbox', { name: /It runs in a terminal/ }).check();
    await form.getByRole('button', { name: 'Add the agent' }).click();
    await expect(form).toHaveCount(0);

    const shop = await project();
    await app.goHome();
    await app.page.getByRole('textbox', { name: 'New task' }).fill(unique('Describe the limiter'));
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(shop.dir);
    await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: `${name} (in a terminal)` });
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    const pane = app.page.getByRole('complementary', { name: /^Conversation with / });
    await expect(pane.getByText(`${name} has gone quiet.`)).toBeVisible();
    const box = pane.getByRole('textbox', { name: `Message ${name}` });
    const screen = pane.locator('.agent-terminal .xterm-rows');

    // A picture cannot be typed: said in words as it is picked, and nothing waits.
    await pane.getByRole('button', { name: 'Attach', exact: true }).click();
    const dialog = app.page.waitForEvent('filechooser');
    await item(app, 'A file from your computer…').click();
    await (await dialog).setFiles([png, pdf]);
    await expect(pane.getByRole('alert')).toHaveText(
      `${name} does not take pictures. Say it in words, or hand the task to an agent that does.`,
    );
    const waits = pane.getByRole('list', { name: 'Goes with your message', exact: true });
    await expect(waits.getByRole('listitem')).toHaveText(['spec.pdf14 bytes×']);

    // A file of the project is named by its path, a file from the computer by where its copy is kept.
    await box.click();
    await app.page.keyboard.type('@rateL');
    await expect(pane.getByRole('listbox').getByRole('option').first()).toHaveText('rateLimit.tssrc/middleware');
    await app.page.keyboard.press('Enter');
    await box.fill('What are these?');
    await pane.getByRole('button', { name: 'Send', exact: true }).click();
    // The terminal breaks the line where it is narrow: the words are looked for without the breaks.
    const typed = async () => ((await screen.textContent()) ?? '').replace(/\s+/g, '');
    await expect.poll(typed).toContain(`Attachedbytheuser:thefile\`${DEMO_FILE}\`oftheproject.`);
    await expect
      .poll(typed)
      .toMatch(/Attachedbytheuser:spec\.pdf,keptforyoutoreadat`[^`]*\/attached\/[^`]*\/spec\.pdf`\./);
    await expect.poll(typed).toContain('Whatarethese?');
    await expect(
      pane.getByRole('list', { name: 'Sent with this message', exact: true }).getByRole('listitem'),
    ).toHaveText(['spec.pdf14 bytes', DEMO_FILE]);
  });
});
