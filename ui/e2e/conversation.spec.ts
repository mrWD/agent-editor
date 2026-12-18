import { DEMO_FILE, expect, test, unique } from './support/fixtures';

/**
 * How a conversation is read. The practice agent, asked to "look around", takes a row of steps
 * the way a real agent does: it reads a file, runs a command of three lines, searches, says a
 * word, runs two more commands of which the last fails, and answers. Each command ends with its
 * exit code, as Codex sends it.
 */
test.describe('The conversation as it is read', () => {
  test('CV-01 CV-02 a run of steps is one line that opens, a long command is one line that opens, and the answer stays open', async ({
    app,
    project,
  }) => {
    await app.openHome();
    await app.createTask({ text: unique('Look around the limiter'), folder: (await project()).dir });

    // Three steps in a row are one line that says what they were. What the agent thought is not shown.
    const steps = app.fold('Ran 1 command, read 1 file, searched 1 time');
    await expect(steps).toHaveCount(1);
    await expect(steps.locator('.fold-head')).toHaveAttribute('aria-expanded', 'false');
    await expect(app.thoughts).toHaveCount(0);
    // Two steps stand as they are, and each says how it ended.
    await expect(app.activities).toHaveText([/^ran\s*npm test\s*passed$/, /^ran\s*npm run lint\s*failed · exit 1$/]);
    // What the agent said along the way and its answer are both there, under its name once.
    await expect(app.conversation.getByRole('article')).toHaveCount(2);
    await expect(app.conversation.locator('.said-head')).toHaveCount(1);
    await expect(app.answers.first()).toHaveText('Two places set a limit.');

    // Pressed, the line opens on every step of the run, the thought among them.
    await steps.locator('.fold-head').click();
    await expect(steps.locator('.fold-head')).toHaveAttribute('aria-expanded', 'true');
    await expect(steps.locator('.thought')).toHaveCount(1);
    await expect(steps.locator('.activity')).toHaveCount(3);
    // A command of three lines is its first line until it is pressed.
    const command = steps.getByRole('button', { name: /^cd src &&/ });
    await expect(command).toHaveText('cd src && …');
    await command.click();
    await expect(command).toHaveText('cd src &&\n  grep -rn "limit" . |\n  sort');
    await command.click();
    await expect(command).toHaveText('cd src && …');
    // A file that was read still opens from its step.
    await steps.getByRole('button', { name: 'src/middleware/rateLimit.ts' }).click();
    await expect(app.page.getByRole('tab', { name: /rateLimit\.ts/ })).toBeVisible();

    // What was opened stays open while the task is left and come back to; pressed again, it closes.
    await app.showView('Changes');
    await app.showView('Code');
    await expect(steps.locator('.activity')).toHaveCount(3);
    await steps.locator('.fold-head').click();
    await expect(steps.locator('.activity')).toHaveCount(0);
  });

  test('CV-03 a turn that was answered since is one line that opens on what was asked, its work and its last word', async ({
    app,
    project,
  }) => {
    await app.openHome();
    const first = unique('Look around the limiter');
    await app.createTask({ text: first, folder: (await project()).dir });
    await expect(app.conversation.getByRole('article')).toHaveCount(2);
    await app.say('And what is the limit?');

    // The first turn is one line: what was asked, and the first line of what the agent said last.
    const turn = app.turn(first);
    await expect(turn).toHaveCount(1);
    await expect(turn.locator('.turn-head')).toHaveAttribute('aria-expanded', 'false');
    await expect(turn.locator('.turn-gist')).toHaveText(/^Practice agent: The limiter allows five attempts a minute/);
    // Of the latest turn, its message and its answer are open.
    await expect(app.messages).toHaveText(['And what is the limit?']);
    await expect(app.conversation.getByRole('article')).toHaveCount(1);

    // Pressed, it opens on the message, one line for all its work, and the last word.
    await turn.locator('.turn-head').click();
    await expect(turn.locator('.turn-head')).toHaveAttribute('aria-expanded', 'true');
    await expect(app.messages).toHaveText([first, 'And what is the limit?']);
    const work = app.fold(/^Worked( for \d+\w*( \d+\w*)?)? · 5 steps, 1 message$/);
    await expect(work).toHaveCount(1);
    await expect(work.locator('.fold-head')).toContainText('1 not done');
    // The word in the middle of the first turn went into the fold; its answer and the new one are open.
    await expect(app.conversation.getByText('Two places set a limit.')).toHaveCount(0);
    await expect(app.conversation.getByRole('article')).toHaveCount(2);
    await expect(app.conversation.locator('.said-head')).toHaveCount(2);

    // The fold holds everything of that turn, in the order it happened.
    await work.locator('.fold-head').click();
    await expect(work.getByText('Two places set a limit.')).toBeVisible();
    await expect(work.locator('.activity')).toHaveCount(5);
    await expect(work.getByRole('heading', { name: /^Plan for this turn/ })).toBeVisible();

    // Pressed again, the turn is one line again, and stays so when the task is left and come back to.
    await turn.locator('.turn-head').click();
    await expect(app.messages).toHaveText(['And what is the limit?']);
    await app.showView('Changes');
    await app.showView('Code');
    await expect(turn.locator('.turn-head')).toHaveAttribute('aria-expanded', 'false');
  });

  test('CV-04 "All steps" shows everything one under another, and the choice is kept', async ({ app, project }) => {
    await app.openHome();
    await app.createTask({ text: unique('Look around the limiter'), folder: (await project()).dir });
    await expect(app.conversation.locator('.fold')).toHaveCount(1);

    await app.allSteps();
    await expect(app.conversation.locator('.fold')).toHaveCount(0);
    await expect(app.activities).toHaveCount(5);
    await expect(app.thoughts).toHaveCount(1);
    // A long command is one line here too.
    await expect(app.conversation.getByRole('button', { name: /^cd src &&/ })).toHaveText('cd src && …');

    // The plan of the turn is open with them.
    await expect(app.conversation.locator('.plan .plan-entry')).toHaveText([
      'Read the file the task is about',
      'Say what was done',
    ]);

    // Kept in the browser: after a reload the conversation is still unfolded.
    await app.page.reload();
    await expect(app.conversation).toBeVisible();
    await expect(app.activities).toHaveCount(5);
    await app.more();
    await expect(app.page.getByRole('button', { name: 'All steps', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await app.page.getByRole('button', { name: 'All steps', exact: true }).click();
    await expect(app.conversation.locator('.fold')).toHaveCount(1);
  });
});

test.describe('The conversation as one quiet line', () => {
  test('CV-09 the plan of a turn is one line that counts its steps, and opens on them', async ({ app, project }) => {
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });

    const plan = app.conversation.locator('.feed > .plan');
    const head = plan.getByRole('button', { name: /^Plan for this turn/ });
    await expect(head).toHaveAttribute('aria-expanded', 'false');
    await expect(head).toHaveText(/^Plan for this turn\s*\d of 2 done$/);
    // Each step is a short bar; what each bar is and how it stands is read out with the line.
    await expect(plan.locator('.plan-bar')).toHaveCount(2);
    await expect(plan.getByRole('img')).toHaveAccessibleName(
      /^Read the file the task is about: (done|now|to do)\. Say what was done: (done|now|to do)$/,
    );
    await expect(plan.locator('.plan-entry')).toHaveCount(0);

    await head.click();
    await expect(head).toHaveAttribute('aria-expanded', 'true');
    await expect(plan.locator('.plan-entry')).toHaveText(['Read the file the task is about', 'Say what was done']);
    await head.click();
    await expect(plan.locator('.plan-entry')).toHaveCount(0);
  });

  test('CV-10 the foot says whose turn it is, and what waits for the user stands out', async ({ app, project }) => {
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const turn = app.conversation.locator('.turn-line');

    // The agent's turn is over: it is the user's, said in a word and in a line.
    await expect(turn.getByRole('status')).toHaveText('Your turn');
    await expect(turn).toContainText('Practice agent finished this turn.');
    // The chat says so in its row too: a mark after its name, read out with it.
    await expect(
      app.conversation
        .getByRole('group', { name: 'Chats of this task' })
        .getByRole('button', { name: 'Main chat your turn' }),
    ).toBeVisible();
    // The box says whom it writes to.
    await expect(app.messageBox).toHaveAttribute(
      'placeholder',
      'Message Practice agent: ask a question or say what to do next',
    );

    // The agent asks: its question stands out on the line, and the foot says the user is waited for.
    await app.askForEdit('Change the limit');
    await expect(
      app.conversation.locator('.needs-row').getByRole('heading', { name: /^Practice agent asks:/ }),
    ).toBeVisible();
    await expect(turn.getByRole('status')).toHaveText('Waiting for you');
    await expect(turn).toContainText('Practice agent asked before going on. Answer above.');
    await expect(turn.getByRole('button', { name: 'Stop this turn' })).toBeVisible();

    await app.answer('Allow this edit');
    await app.turnEnds();
    await expect(turn.getByRole('status')).toHaveText('Your turn');
    await expect(turn.getByRole('button', { name: 'Stop this turn' })).toHaveCount(0);
  });

  test('CV-11 the head is one line; "More" holds Look back, All steps and the team, and closes as a menu does', async ({
    app,
    project,
  }) => {
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });

    // The agent, its model, how full its context is and "More" stand on one line.
    const middles = await Promise.all(
      [
        app.conversation.getByLabel('The agent of this task').or(app.conversation.locator('.agent-title')),
        app.conversation.getByLabel('Model of Practice agent'),
        app.conversation.getByRole('meter', { name: 'Context used' }),
        app.conversation.getByRole('button', { name: 'More', exact: true }),
      ].map(async (part) => {
        const box = (await part.boundingBox())!;
        return Math.round(box.y + box.height / 2);
      }),
    );
    expect(Math.max(...middles) - Math.min(...middles), middles.join(', ')).toBeLessThanOrEqual(2);
    await expect(app.conversation.getByRole('meter', { name: 'Context used' })).toHaveText(/^\d+%$/);
    // Nothing of what "More" holds is out before it is opened.
    for (const name of ['Look back', 'All steps', 'Solo']) {
      await expect(app.conversation.getByRole('button', { name, exact: true })).toHaveCount(0);
    }

    await app.more();
    const more = app.conversation.getByRole('region', { name: 'More of this conversation' });
    for (const name of ['Look back', 'All steps', 'Solo']) {
      await expect(more.getByRole('button', { name, exact: true })).toBeVisible();
    }
    // Escape closes it and gives the keyboard back to its button; so does a press anywhere else.
    await app.page.keyboard.press('Escape');
    await expect(more).toBeHidden();
    await expect(app.conversation.getByRole('button', { name: 'More', exact: true })).toBeFocused();
    await app.more();
    await app.messageBox.click();
    await expect(more).toBeHidden();

    // A choice closes it, and the conversation shows what was chosen: here, what the agent thought.
    await expect(app.thoughts).toHaveCount(0);
    await app.inMore('All steps');
    await expect(app.thoughts).toHaveCount(1);
    await app.inMore('All steps');
    await expect(app.thoughts).toHaveCount(0);
  });
});

test.describe('What each step came to', () => {
  test('CV-12 an edit says how many lines it added and took out, counted from the change once it is made', async ({
    app,
    project,
  }) => {
    await app.openHome();
    await app.createTask({ text: unique('Change the limit'), folder: (await project()).dir, until: 'question' });

    // While it waits for the user nothing is changed, so nothing is counted.
    const edit = app.activities.filter({ hasText: /edit/ });
    await expect(edit).toHaveText(new RegExp(`^wants to edit\\s*${DEMO_FILE}$`));
    await expect(edit.locator('.step-lines')).toHaveCount(0);

    // Made: the agent sent only the line it replaced, and one line went and one came.
    await app.answer('Allow this edit');
    await app.turnEnds();
    await expect(edit.locator('.verb')).toHaveText('edited');
    await expect(edit.locator('.step-lines .plus')).toHaveText('+1');
    await expect(edit.locator('.step-lines .minus')).toHaveText('−1');
    await expect(edit.locator('.step-lines .sr-only')).toHaveText('1 line added, 1 taken out');
    // A step that read the file changed nothing.
    await expect(app.activities.filter({ hasText: /^read/ }).locator('.step-lines')).toHaveCount(0);

    // Kept with the conversation: there again when it is opened again.
    await app.page.reload();
    await expect(edit.locator('.step-lines .plus')).toHaveText('+1');
    await expect(edit.locator('.step-lines .minus')).toHaveText('−1');

    // An edit the user did not allow changed nothing, and says no count.
    await app.askForEdit('Change the limit once more');
    await app.answer('Do not edit');
    await app.turnEnds();
    const refused = app.activities.filter({ hasText: /edit/ });
    await expect(refused).toHaveText(new RegExp(`^tried to edit\\s*${DEMO_FILE}\\s*not done$`));
    await expect(refused.locator('.step-lines')).toHaveCount(0);
  });

  test('CV-13 a command says whether it passed or failed, with the code it exited with, and a search says neither', async ({
    app,
    project,
  }) => {
    await app.openHome();
    await app.createTask({ text: unique('Look around the limiter'), folder: (await project()).dir });

    const passed = app.activities.filter({ hasText: 'npm test' }).locator('.status');
    const failed = app.activities.filter({ hasText: 'npm run lint' }).locator('.status');
    await expect(passed).toHaveText('passed');
    await expect(passed).toHaveClass(/\bpassed\b/);
    await expect(failed).toHaveText('failed · exit 1');
    await expect(failed).toHaveClass(/\bfailed\b/);

    // In a fold too; a search is no command and ends in no code.
    const steps = app.fold('Ran 1 command, read 1 file, searched 1 time');
    await steps.locator('.fold-head').click();
    await expect(steps.locator('.activity')).toHaveText([
      new RegExp(`^read\\s*${DEMO_FILE}$`),
      /^ran\s*cd src && …\s*passed$/,
      /^searched\s*Search for windowMs$/,
    ]);

    // Kept with the conversation.
    await app.page.reload();
    await expect(app.activities.filter({ hasText: 'npm run lint' }).locator('.status')).toHaveText('failed · exit 1');
  });
});

test.describe('The conversation while the agent works', () => {
  // Slow enough to see a turn half way through.
  test.use({ mockDelayMs: 300 });

  test('CV-05 while the agent works, the fold says what it is at', async ({ app, project }) => {
    test.slow();
    await app.openHome();
    await app.createTask({ text: unique('Look around the limiter'), folder: (await project()).dir, until: 'started' });
    // The run is three steps long for a moment before the agent says its word: the line under it names the newest.
    await expect(app.conversation.locator('.fold-now')).toHaveText(/^(is searching|searched) Search for windowMs$/);
    await app.turnEnds();
    await expect(app.conversation.locator('.fold-now')).toHaveCount(0);
  });

  test('CV-14 a command that still runs says nothing of how it ends, and says it the moment it has', async ({
    app,
    project,
  }) => {
    test.slow();
    await app.openHome();
    // Every way a step's line is drawn, as it is drawn: none is missed between two looks.
    await app.page.evaluate(() => {
      const drawn: string[] = [];
      (window as unknown as { drawn: string[] }).drawn = drawn;
      new MutationObserver(() => {
        for (const row of document.querySelectorAll('.activity')) {
          const text = Array.from(row.children, (part) => (part.textContent ?? '').trim())
            .filter(Boolean)
            .join(' ');
          if (text.includes('npm test') && drawn[drawn.length - 1] !== text) drawn.push(text);
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await app.createTask({ text: unique('Look around the limiter'), folder: (await project()).dir });

    const drawn = await app.page.evaluate(() => (window as unknown as { drawn: string[] }).drawn);
    expect(drawn[0]).toBe('is running npm test');
    expect(drawn).toContain('ran npm test passed');
    // Never "ran" without how it ended: what the step came to comes with its end.
    expect(drawn.filter((text) => text.startsWith('ran ') && !text.endsWith(' passed'))).toEqual([]);
  });
});

test.describe('A message on its way', () => {
  test('CV-08 a message stands in the conversation the moment it is sent, and leaves nothing when it is refused', async ({
    app,
    project,
  }) => {
    // The page talks to the core through this test, which holds a message back on its way there,
    // as a core does that first wakes the agent and looks at the code.
    let holding = false;
    const held: { id: number; letThrough: () => void; refuse: (why: string) => void }[] = [];
    await app.page.routeWebSocket(/\/ws$/, (socket) => {
      const toCore = socket.connectToServer();
      socket.onMessage((message) => {
        const sent = typeof message === 'string' ? (JSON.parse(message) as { id: number; method?: string }) : null;
        if (!holding || sent?.method !== 'tasks.prompt') return toCore.send(message);
        held.push({
          id: sent.id,
          letThrough: () => toCore.send(message),
          refuse: (why) => socket.send(JSON.stringify({ id: sent.id, error: { message: why } })),
        });
      });
    });
    await app.openHome();
    await app.createTask({ text: unique('Explain the limiter'), folder: (await project()).dir });
    const onItsWay = app.conversation.locator('.said-now');
    const bubbles = app.conversation.locator('.bubble');
    await expect(bubbles).toHaveCount(1);

    // Sent, and the core has not heard of it yet: it stands at the end of the conversation all the
    // same, the box is empty, and nobody is told it is their turn.
    holding = true;
    await app.messageBox.fill('And what does it answer after that?');
    await app.sendButton.click();
    await expect(onItsWay.locator('.bubble')).toHaveText('And what does it answer after that?');
    await expect(onItsWay).toContainText('On its way to Practice agent.');
    await expect(app.messageBox).toHaveValue('');
    await expect(app.conversation.getByText('finished this turn.')).toHaveCount(0);
    await expect(app.conversation.locator('.turn-line').getByRole('status')).toHaveText('Sending');
    await expect.poll(() => held.length).toBe(1);

    // The core takes it and says it itself: it stands there once, on its way no longer, and the turn
    // before it is one line.
    held.shift()!.letThrough();
    await expect(onItsWay).toHaveCount(0);
    await expect(app.asked).toHaveCount(2);
    await expect(bubbles).toHaveText(['And what does it answer after that?']);
    await app.turnEnds();

    // A message the core refuses leaves nothing in the conversation, and its words are back in the box.
    await app.messageBox.fill('One more thing');
    await app.sendButton.click();
    await expect(onItsWay.locator('.bubble')).toHaveText('One more thing');
    await expect.poll(() => held.length).toBe(1);
    held.shift()!.refuse('The agent is still working. Wait for it or stop the turn.');
    await expect(onItsWay).toHaveCount(0);
    await expect(app.asked).toHaveCount(2);
    await expect(bubbles).toHaveText(['And what does it answer after that?']);
    await expect(app.messageBox).toHaveValue('One more thing');
    await expect(app.conversation.getByText('The agent is still working.')).toBeVisible();
  });
});
