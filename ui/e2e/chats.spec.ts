import AxeBuilder from '@axe-core/playwright';
import { AGENT, DEMO_FILE, DEMO_TEXT, expect, PLAIN_ANSWER, readIn, test, unique, type App } from './support/fixtures';

const NOT_ALLOWED = 'I left the file as it was, because the edit was not allowed.';
const EDITED = 'Done. The limit now comes from config instead of a fixed 5. One file changed.';
const REFUSED = `This chat only reads, so the editor refused: Edit ${DEMO_FILE}.`;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The row of chats over the conversation. */
const chats = (app: App) => app.conversation.getByRole('group', { name: 'Chats of this task' });
/** One chat in that row, by its name. What follows the name is what the chat is doing: "Main chat your turn". */
const chat = (app: App, name: string) =>
  chats(app).getByRole('button', { name: new RegExp(`^${escaped(name)} (working|asks you|your turn|asleep|new)$`) });
/** The line that says what the chat in front may do, with its switch. */
const mayDo = (app: App) => app.conversation.getByRole('region', { name: 'What this chat may do' });
const modeOf = (app: App) => app.conversation.getByLabel(`What ${AGENT} may do without asking`);
/** What the row holds, as each of its buttons is called: the chats with what they are doing, "Close …" and "New chat". */
const row = (app: App) =>
  chats(app)
    .getByRole('button')
    .evaluateAll((all) =>
      all.map((one) => one.getAttribute('aria-label') ?? (one.textContent ?? '').replace(/\s+/g, ' ').trim()),
    );

/** Adds a chat to the task on screen and waits until it is in front. */
async function addChat(app: App, name: string) {
  await chats(app).getByRole('button', { name: 'New chat' }).click();
  await expect(chat(app, name)).toHaveAttribute('aria-pressed', 'true');
}

/** Sends a message to the chat in front without waiting for anything. */
async function send(app: App, text: string) {
  await app.messageBox.fill(text);
  await app.sendButton.click();
}

test.describe('Several chats in one task', () => {
  test('CH-01 "+" adds a chat with the agent of the task, which has not begun and only reads', async ({
    app,
    project,
  }) => {
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: (await project()).dir });

    // A task has its main chat, and that one cannot be closed.
    await expect.poll(() => row(app)).toEqual(['Main chat your turn', 'New chat']);
    await expect(chat(app, 'Main chat')).toHaveAttribute('aria-pressed', 'true');

    await addChat(app, 'Chat 2');
    await expect(chat(app, 'Chat 2')).toHaveAccessibleName('Chat 2 new');
    await expect(chat(app, 'Main chat')).toHaveAttribute('aria-pressed', 'false');
    await expect(app.messageBox).toBeFocused();
    // Nothing of the main chat is in it; it says what it is, and that it only reads.
    await expect(app.messages).toHaveCount(0);
    await expect(app.answers).toHaveCount(0);
    await expect(app.conversation.getByRole('heading', { name: 'A chat beside the main one' })).toBeVisible();
    await expect(mayDo(app)).toContainText(
      `This chat only reads. ${AGENT} is told not to change files, and the editor refuses the edits it asks for.`,
    );
    await expect(mayDo(app).getByRole('checkbox', { name: 'Let it change files' })).not.toBeChecked();
    // What belongs to the task stands with its main chat: the team, looking back, and the mode it may pick.
    await app.more();
    for (const name of ['Solo', 'Look back']) {
      await expect(app.conversation.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await app.closeMore();
    await expect(modeOf(app)).toHaveCount(0);

    // Its first message names it, and its agent answers in it alone.
    await app.say('Explain the window\nin two lines');
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window your turn');
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
    await expect(app.conversation.getByLabel(`Model of ${AGENT}`)).toHaveValue('practice');
    await expect(modeOf(app)).toHaveCount(0);

    // The main chat is as it was, with everything that is the task's.
    await chat(app, 'Main chat').click();
    await expect(app.messages).toHaveText([title]);
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
    await expect(mayDo(app)).toHaveCount(0);
    await app.more();
    await expect(app.conversation.getByRole('button', { name: 'Solo', exact: true })).toBeVisible();
    await app.closeMore();
    await expect(modeOf(app)).toHaveValue('ask');
  });

  test('CH-03 a chat only reads: an edit is refused by the editor, until the user lets it change files', async ({
    app,
    project,
  }) => {
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    await addChat(app, 'Chat 2');

    // Asked to edit, its agent asks; the editor says no by itself and the user is asked nothing.
    await send(app, 'Change the limit');
    await expect(app.answers).toHaveText([NOT_ALLOWED]);
    await expect(app.conversation.getByText(REFUSED)).toBeVisible();
    await expect(app.question).toBeHidden();
    await expect(app.conversation.getByText(/^You answered/)).toHaveCount(0);
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    // The agent was told so in front of the message.
    await app.allSteps();
    await expect(app.thoughts.first()).toContainText('In this chat you only read');

    // The switch warns first, and can be left alone.
    const allow = mayDo(app).getByRole('checkbox', { name: 'Let it change files' });
    const warning = mayDo(app).getByRole('group', { name: 'Let this chat change files?' });
    await allow.click();
    await expect(warning).toContainText(
      'Two agents that write in one folder can overwrite each other’s work, and the editor does not keep them apart.',
    );
    await expect(allow).not.toBeChecked();
    await warning.getByRole('button', { name: 'Keep it reading' }).click();
    await expect(warning).toBeHidden();
    await expect(mayDo(app)).toContainText('This chat only reads.');

    // Said yes to, the chat says what it may do now, and its mode is the user's to pick.
    await allow.click();
    await warning.getByRole('button', { name: 'Let it change files' }).click();
    await expect(allow).toBeChecked();
    await expect(mayDo(app)).toContainText(
      'This chat may change files. Two agents that write in one folder can overwrite each other’s work.',
    );
    await expect(app.conversation.getByText(`You let ${AGENT} change files in this chat.`)).toBeVisible();
    await expect(modeOf(app)).toHaveValue('ask');

    // Now its question comes to the user, as in the main chat, and the edit is made when allowed.
    await app.askForEdit('Change the limit');
    await app.answer('Allow this edit');
    await expect(app.answers.last()).toHaveText(EDITED);
    expect(readIn(folder, DEMO_FILE)).toContain('limit: limits.login,');

    // Taken back, it needs no second word, and the chat only reads again.
    await allow.click();
    await expect(allow).not.toBeChecked();
    await expect(app.conversation.getByText(/^This chat only reads again:/)).toBeVisible();
    await expect(modeOf(app)).toHaveCount(0);
    await send(app, 'Change the limit once more');
    await expect(app.conversation.getByText(REFUSED)).toHaveCount(2);
    await expect(app.answers.last()).toHaveText(NOT_ALLOWED);
  });

  test('CH-04 picked code and what is typed: the code goes to the chat in front, each chat keeps its own words', async ({
    app,
    project,
  }) => {
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: (await project()).dir });
    await app.openFile(DEMO_FILE);
    await addChat(app, 'Chat 2');

    // Words typed in one chat are not in the box of the other.
    await app.messageBox.fill('A thought for the second chat');
    await chat(app, 'Main chat').click();
    await expect(app.messageBox).toHaveValue('');
    await app.messageBox.fill('A thought for the main chat');
    await chat(app, 'Chat 2').click();
    await expect(app.messageBox).toHaveValue('A thought for the second chat');

    // Code picked in the editor is asked about in the chat in front.
    await app.editor.getByText('loginLimiter').click();
    await app.page.keyboard.press('Home');
    await app.page.keyboard.press('Shift+ArrowDown');
    await app.page.keyboard.press('ControlOrMeta+k');
    const quote = app.conversation.locator('.quote');
    await expect(quote).toContainText('rateLimit.ts line 1');
    await expect(app.messageBox).toBeFocused();
    await app.say('What does this do?');
    await expect(quote).toBeHidden();
    await expect(app.messages).toHaveText(
      [
        `About \`${DEMO_FILE}\`, line 1:\n\n\`\`\`\nexport const loginLimiter = rateLimit({\n\`\`\`\n\nWhat does this do?`,
      ],
      { useInnerText: true },
    );

    // The main chat got none of it, and still holds what was typed there.
    await chat(app, 'Main chat').click();
    await expect(app.messages).toHaveText([title]);
    await expect(app.messageBox).toHaveValue('A thought for the main chat');
  });

  test('CH-07 Home goes by the main chat: a question in another chat is answered in the task', async ({
    app,
    project,
  }) => {
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: (await project()).dir });
    await addChat(app, 'Chat 2');
    const allow = mayDo(app).getByRole('checkbox', { name: 'Let it change files' });
    await allow.click();
    await mayDo(app).getByRole('button', { name: 'Let it change files' }).click();
    await expect(allow).toBeChecked();
    await app.askForEdit('Change the limit');
    await expect(chat(app, 'Change the limit')).toHaveAccessibleName('Change the limit asks you');
    await expect(chat(app, 'Main chat')).toHaveAccessibleName('Main chat your turn');

    // On Home the task stands where its main chat puts it.
    await app.goHome();
    await expect(app.stageRow('Your turn', title)).toBeVisible();
    // Back in the task the chat is still in front, with its question open.
    await app.stageRow('Your turn', title).getByRole('link', { name: title }).click();
    await expect(chat(app, 'Change the limit')).toHaveAttribute('aria-pressed', 'true');
    await expect(app.question).toBeVisible();
    await app.answer('Do not edit');
    await expect(app.answers.last()).toHaveText(NOT_ALLOWED);
  });
});

test.describe('The chats can be read and used without a mouse', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`CH-16 the row of chats and what a chat says of itself pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      // As in `a11y.spec`: axe reads the markup and the styles computed from it, the same in every engine.
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const problems = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .include('.agent-pane')
          .analyze();
        return found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      await app.openHome();
      await expect(app.page.locator('html')).toHaveAttribute('data-theme', theme);
      await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
      await addChat(app, 'Chat 2');
      expect.soft(await problems(), 'A chat nothing was said in').toEqual([]);

      // The question before it may change files, and the chat with a refusal in it.
      await send(app, 'Change the limit');
      await expect(app.conversation.getByText(REFUSED)).toBeVisible();
      await app.turnEnds();
      await mayDo(app).getByRole('checkbox', { name: 'Let it change files' }).click();
      await expect(mayDo(app).getByRole('group', { name: 'Let this chat change files?' })).toBeVisible();
      expect.soft(await problems(), 'A chat that was refused an edit, asked whether it may write').toEqual([]);

      // The keyboard alone: the row is reached and a chat is put in front with it.
      await chat(app, 'Main chat').focus();
      await app.page.keyboard.press('Enter');
      await expect(chat(app, 'Main chat')).toHaveAttribute('aria-pressed', 'true');
      expect.soft(await problems(), 'The main chat, with another chat beside it').toEqual([]);
    });
  }
});

test.describe('Several chats at work', () => {
  // Slow enough for two turns to be seen under way at once.
  test.use({ mockDelayMs: 300 });

  test('CH-02 two chats work at the same time, and each answer lands in its own conversation', async ({
    app,
    project,
  }) => {
    test.slow();
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: (await project()).dir });
    await addChat(app, 'Chat 2');

    await send(app, 'Explain the window');
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window working');
    // While it works, the main chat is written to as well.
    await chat(app, 'Main chat').click();
    await send(app, 'And who calls it?');
    await expect(chat(app, 'Main chat')).toHaveAccessibleName('Main chat working');
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window working');
    await expect(app.conversation.getByText('Working', { exact: true })).toBeVisible();

    await expect(chat(app, 'Main chat')).toHaveAccessibleName('Main chat your turn', { timeout: 30_000 });
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window your turn', {
      timeout: 30_000,
    });
    // The first turn of the main chat is one line now; the latest stands open.
    await expect(app.turn(title)).toHaveCount(1);
    await expect(app.messages).toHaveText(['And who calls it?']);
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
    await chat(app, 'Explain the window').click();
    await expect(app.messages).toHaveText(['Explain the window']);
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
  });

  test('CH-05 closing a chat whose agent works asks first; closed, it is gone and the main chat is in front', async ({
    app,
    project,
  }) => {
    test.slow();
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: (await project()).dir });
    await addChat(app, 'Chat 2');
    await addChat(app, 'Chat 3');

    // A chat that does nothing closes at once.
    await chats(app).getByRole('button', { name: 'Close Chat 3' }).click();
    await expect(chat(app, 'Chat 3')).toHaveCount(0);
    await expect(chat(app, 'Main chat')).toHaveAttribute('aria-pressed', 'true');

    await chat(app, 'Chat 2').click();
    await send(app, 'Explain the window');
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window working');
    const close = chats(app).getByRole('button', { name: 'Close Explain the window' });
    const asked = app.conversation.getByRole('group', { name: 'Close this chat?' });
    await close.click();
    await expect(asked).toContainText(`${AGENT} is still working in this chat. Closing the chat stops it.`);
    await asked.getByRole('button', { name: 'Keep it open' }).click();
    await expect(asked).toBeHidden();
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window working');

    await close.click();
    await asked.getByRole('button', { name: 'Close and stop it' }).click();
    await expect(chat(app, 'Explain the window')).toHaveCount(0);
    await expect(chat(app, 'Main chat')).toHaveAttribute('aria-pressed', 'true');
    await expect(app.messages).toHaveText([title]);
    // It stays closed, and the next chat does not take its name.
    await app.page.reload();
    await expect.poll(() => row(app)).toEqual(['Main chat your turn', 'New chat']);
    await addChat(app, 'Chat 4');
  });
});

test.describe('What survives of the chats', () => {
  // The core is restarted here, so the test has one of its own.
  test.use({ freshCore: true });

  test('CH-06 after a reload and after a restart of the core each chat has its own history, and a message wakes it', async ({
    app,
    project,
    core,
  }) => {
    const title = unique('Describe the limiter');
    await app.openHome();
    const taskId = await app.createTask({ text: title, folder: (await project()).dir });
    await addChat(app, 'Chat 2');
    await app.say('Explain the window');
    await addChat(app, 'Chat 3');
    await app.say('Where is the limit set?');

    // A reload: the same chats, the same one in front, each with what was said in it.
    await app.page.reload();
    await expect
      .poll(() => row(app))
      .toEqual([
        'Main chat your turn',
        'Explain the window your turn',
        'Close Explain the window',
        'Where is the limit set? your turn',
        'Close Where is the limit set?',
        'New chat',
      ]);
    await expect(chat(app, 'Where is the limit set?')).toHaveAttribute('aria-pressed', 'true');
    await expect(app.messages).toHaveText(['Where is the limit set?']);
    await chat(app, 'Explain the window').click();
    await expect(app.messages).toHaveText(['Explain the window']);
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);

    // Leaving the task and coming back changes nothing either.
    await app.goHome();
    await app.openTask(taskId);
    await expect(chat(app, 'Explain the window')).toHaveAttribute('aria-pressed', 'true');
    await expect(app.messages).toHaveText(['Explain the window']);

    await core.restart();
    await app.page.reload();

    // After a restart no agent runs, in the main chat or in any other; everything said is there.
    await expect(chat(app, 'Main chat')).toHaveAccessibleName('Main chat asleep');
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window asleep');
    await expect(chat(app, 'Where is the limit set?')).toHaveAccessibleName('Where is the limit set? asleep');
    await expect(app.messages).toHaveText(['Explain the window']);
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
    await expect(app.conversation.getByText('The editor was closed, so this chat’s agent was stopped.')).toBeVisible();
    await expect(app.conversation.getByRole('heading', { name: 'No agent is running' })).toBeVisible();
    await expect(mayDo(app)).toContainText('This chat only reads.');

    // The next message starts the chat's agent again and tells it the chat, not the main conversation.
    await app.say('And the limit?');
    await expect(
      app.conversation.getByText('The agent was started again and told what was said before.'),
    ).toBeVisible();
    await app.allSteps();
    const told = app.thoughts.last();
    await expect(told).toContainText('This chat continues an earlier conversation. What was said before:');
    await expect(told).toContainText('User: Explain the window');
    await expect(told).toContainText('Now the user says: And the limit?');
    await expect(told).not.toContainText(`User: ${title}`);
    await expect(app.answers).toHaveText([PLAIN_ANSWER, PLAIN_ANSWER]);
    // That woke this chat alone.
    await expect(chat(app, 'Explain the window')).toHaveAccessibleName('Explain the window your turn');
    await expect(chat(app, 'Main chat')).toHaveAccessibleName('Main chat asleep');
    await chat(app, 'Main chat').click();
    await expect(app.messages).toHaveText([title]);
    expect((await core.task(taskId)).state).toBe('asleep');
  });
});

test.describe('A chat with another agent', () => {
  test.use({ twoAgents: true });

  test('CH-08 a chat is given to another installed agent; the task keeps its own', async ({ app, project }) => {
    const second = 'Second practice agent';
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    await addChat(app, 'Chat 2');
    await app.say('Explain the window');

    await app.conversation.getByLabel('The agent of this chat').selectOption({ label: second });
    const pane = app.page.getByRole('complementary', { name: `Conversation with ${second}` });
    await expect(pane).toBeVisible();
    await expect(pane.getByText(`This chat was handed from ${AGENT} to ${second}.`)).toBeVisible();
    await expect(pane.getByRole('region', { name: 'What this chat may do' })).toContainText(
      `${second} is told not to change files`,
    );
    await pane.getByRole('textbox', { name: `Message ${second}` }).fill('And the limit?');
    await pane.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(pane.getByText(`${second} finished this turn.`)).toBeVisible();
    // The chat's first turn is one line now: the answer in sight is the new agent's.
    await expect(pane.locator('.feed > .turn')).toHaveCount(1);
    await expect(pane.getByRole('article').getByRole('paragraph')).toHaveText([PLAIN_ANSWER]);

    // The main chat is still the first agent's.
    await pane
      .getByRole('group', { name: 'Chats of this task' })
      .getByRole('button', { name: /^Main chat / })
      .click();
    await expect(app.conversation).toBeVisible();
    await expect(app.conversation.getByLabel('The agent of this task')).toHaveValue('mock');
  });
});
