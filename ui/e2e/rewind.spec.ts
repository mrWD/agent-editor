import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { AGENT_LINE, DEMO_FILE, DEMO_TEXT, expect, readIn, test, unique } from './support/fixtures';

const EDITED_TEXT = DEMO_TEXT.replace('  limit: 5,', AGENT_LINE);

/** The parts of looking back: the line of points over everything, the middle, and going back at its foot. */
function lookBack(page: Page) {
  const bar = page.getByRole('region', { name: 'Look back' });
  return {
    bar,
    ticks: bar.getByRole('group', { name: /^Points from \d\d:\d\d to now$/ }).getByRole('button'),
    stretches: bar.getByRole('list', { name: 'What changed after each point' }).getByRole('listitem'),
    files: page.getByRole('complementary', { name: 'Files at the chosen point' }),
    going: page.getByRole('region', { name: 'Going back' }),
  };
}

test.describe('Looking back and going back', () => {
  test('RW-01 RW-02 a point shows the code then beside the code now; going back puts it back; it can be undone', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');

    await app.inMore('Look back');
    const back = lookBack(app.page);
    await expect(back.ticks).toHaveText([/^\d\d:\d\d Start$/, /^\d\d:\d\d Your message$/, /^\d\d:\d\d Now$/]);
    // After each point: what changed, by whom, in how many lines.
    await expect(back.stretches).toHaveText(['no file changed', /rateLimit\.ts\+1−1$/]);
    // Nothing is picked yet: the line stands at now and the middle says what to do.
    await expect(back.ticks.last()).toHaveAttribute('aria-current', 'true');
    await expect(app.page.getByRole('heading', { name: 'Looking back' })).toBeVisible();
    await expect(back.going).toHaveCount(0);

    const message = back.bar.getByRole('button', {
      name: /^\d\d:\d\d Your message, the code before “Change the limit”$/,
    });
    await message.click();
    await expect(message).toHaveAttribute('aria-current', 'true');
    await expect(back.bar).toContainText(/undone if you go back to \d\d:\d\d/);
    await expect(back.stretches.nth(1)).toContainText('would be undone');
    await expect(back.files.getByRole('heading')).toHaveText(/^Files at \d\d:\d\d$/);
    await expect(back.files).toContainText('One differs from now. The rest are the same as now.');
    await expect(back.files.getByRole('button', { name: /^rateLimit\.ts/ })).toHaveAttribute('aria-current', 'true');
    await expect(back.files).toContainText('src/middleware');
    // The code then, with what was taken out since in red; the code now, with what was added since in green.
    const then = app.page.getByRole('region', { name: /^Then, at \d\d:\d\d$/ });
    const now = app.page.getByRole('region', { name: 'Now', exact: true });
    await expect(then.locator('.lb-line.gone')).toHaveText([/limit: 5,/]);
    await expect(now.locator('.lb-line.new')).toHaveText([/limit: limits\.login,/]);
    await expect(then.locator('.lb-line.same').first()).toContainText('export const loginLimiter');
    // Looking changes nothing.
    expect(readIn(folder, DEMO_FILE)).toBe(EDITED_TEXT);

    await expect(back.going.getByRole('heading')).toHaveText(/^Go back to \d\d:\d\d\?$/);
    await expect(back.going).toContainText(
      'Puts 1 file back as it was then. Commits are not touched, and going back can be undone.',
    );
    await back.going.getByRole('button', { name: 'Go back to this point' }).click();

    // Back in the conversation, with the code as it was.
    await expect(app.messageBox).toBeVisible();
    await expect(back.bar).toHaveCount(0);
    const told = app.conversation.locator('.rewound');
    await expect(told).toContainText(/You went back to \d\d:\d\d \(Change the limit\): one file was put back\./);
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    await expect(app.turn(/Describe the limiter/)).toHaveCount(1);
    await expect(app.messages).toHaveText(['Change the limit']);

    await told.getByRole('button', { name: 'Undo going back' }).click();
    await expect(app.conversation.locator('.rewound')).toHaveCount(2);
    expect(readIn(folder, DEMO_FILE)).toBe(EDITED_TEXT);
  });

  test('RW-03 going back keeps the lines the user wrote by hand', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs: 60 * 1000,', ' // mine');
    await app.saveWithKeyboard();

    await app.inMore('Look back');
    const back = lookBack(app.page);
    await expect(back.ticks).toHaveText([/Start$/, /Your message$/, /Edit by hand$/, /Now$/]);
    await back.bar.getByRole('button', { name: /the code before “Change the limit”$/ }).click();
    const keep = back.going.getByRole('checkbox', { name: 'Keep my own edits to rateLimit.ts' });
    await expect(keep).toBeChecked();
    // The stretch after the edit by hand is the user's: it stays.
    await expect(back.stretches.nth(2)).toContainText('stays');
    await expect(back.stretches.nth(1)).toContainText('would be undone');
    const mine = back.files.getByRole('group', { name: 'With lines you wrote' });
    await expect(mine).toContainText('rateLimit.ts');
    await expect(mine).toContainText('can stay');
    await expect(back.going).toContainText(
      'Puts 1 file back as it was then. Your own lines in rateLimit.ts stay. Commits are not touched',
    );
    // Not keeping them says so at once, on the line and by the file.
    await keep.uncheck();
    await expect(back.stretches.nth(2)).toContainText('would be undone');
    await expect(mine).toContainText('goes back too');
    await keep.check();
    await back.going.getByRole('button', { name: 'Go back to this point' }).click();

    await expect(app.conversation.locator('.rewound')).toContainText('your own lines stayed');
    const text = readIn(folder, DEMO_FILE);
    expect(text).toContain('  limit: 5,');
    expect(text).toContain('windowMs: 60 * 1000, // mine');
  });

  test('RW-04 going back can take the later messages out of the chat', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const first = unique('Describe the limiter');
    const taskId = await app.createTask({ text: first, folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');

    await app.inMore('Look back');
    const back = lookBack(app.page);
    await back.bar.getByRole('button', { name: /the code before “Change the limit”$/ }).click();
    await back.going.getByRole('checkbox', { name: 'Also remove the later messages' }).check();
    await expect(back.going).toContainText(
      'Practice agent is started again and told only what is left of the conversation.',
    );
    await back.going.getByRole('button', { name: 'Go back to this point' }).click();

    await expect(app.conversation.locator('.rewound')).toContainText('and the later messages left the chat');
    await expect(app.messages).toHaveText([first]);
    await expect(app.conversation.getByRole('heading', { name: 'No agent is running' })).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);

    // The next agent hears only what is left.
    await app.say('And who calls it?');
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(app.thoughts.last()).toContainText(`User: ${first}`);
    await expect(app.thoughts.last()).not.toContainText('Change the limit');
  });

  test('RW-05 "Back to now" leaves everything as it is; a folder without git has nothing to look back at', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');
    await app.inMore('Look back');
    const back = lookBack(app.page);
    await back.bar.getByRole('button', { name: /Start, the code before your first message$/ }).click();
    await back.bar.getByRole('button', { name: 'Back to now' }).click();
    await expect(app.messageBox).toBeVisible();
    await expect(back.bar).toHaveCount(0);
    await expect(app.conversation.locator('.rewound')).toHaveCount(0);
    expect(readIn(folder, DEMO_FILE)).toBe(EDITED_TEXT);

    const plain = await project({ git: false });
    await app.goHome();
    await app.createTask({ text: unique('Describe the folder'), folder: plain.dir });
    await app.more();
    await expect(app.conversation.getByRole('button', { name: 'Look back' })).toHaveCount(0);
    await app.closeMore();
  });

  test('RW-07 the arrow keys and two buttons move along the points; the conversation is cut at the point', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const first = unique('Describe the limiter');
    await app.createTask({ text: first, folder: shop.dir });
    await app.letAgentEdit('Change the limit');

    await app.inMore('Look back');
    const back = lookBack(app.page);
    const [start, message, now] = [back.ticks.nth(0), back.ticks.nth(1), back.ticks.nth(2)];
    await expect(now).toHaveAttribute('aria-current', 'true');
    await expect(now).toHaveAccessibleName(/^\d\d:\d\d Now, the code you have$/);
    const earlier = back.bar.getByRole('button', { name: 'Earlier point' });
    const later = back.bar.getByRole('button', { name: 'Later point' });
    await expect(later).toBeDisabled();
    // Nothing is cut at now: the whole conversation, and what brings it back.
    const said = app.conversation.getByLabel('The conversation at the point you look at');
    await expect(said).toContainText(first);
    await expect(said).toContainText('Change the limit');
    await expect(said.locator('.lb-here')).toHaveCount(0);
    await expect(app.conversation).toContainText('The conversation comes back as it is when you return to now.');

    // ← steps back from now to the latest point, then to the one before.
    await app.page.keyboard.press('ArrowLeft');
    await expect(message).toHaveAttribute('aria-current', 'true');
    const here = said.locator('.lb-here');
    await expect(here).toContainText(/^\d\d:\d\d · the code you see is from just before this/);
    await expect(here).toContainText('Change the limit');
    // What came after the point is there, set apart; what came before stands as it is.
    const afterwards = said.getByRole('group', { name: 'Later in the chat' });
    await expect(afterwards).toContainText('Done. The limit now comes from config');
    await expect(afterwards).not.toContainText(first);

    await app.page.keyboard.press('ArrowLeft');
    await expect(start).toHaveAttribute('aria-current', 'true');
    await expect(earlier).toBeDisabled();
    await expect(here).toContainText(first);
    await expect(afterwards).toContainText('Change the limit');
    // At the first point nothing comes before it to compare with.
    await expect(app.page.getByRole('button', { name: 'The point before' })).toBeDisabled();

    // → and the button step forward again, up to now.
    await app.page.keyboard.press('ArrowRight');
    await expect(message).toHaveAttribute('aria-current', 'true');
    await later.click();
    await expect(now).toHaveAttribute('aria-current', 'true');
    await expect(app.page.getByText(/^This is the code you have now\./)).toBeVisible();
    await earlier.click();
    await expect(message).toHaveAttribute('aria-current', 'true');
    // With a point under the keyboard, the keyboard moves with the point.
    await message.focus();
    await app.page.keyboard.press('ArrowLeft');
    await expect(start).toBeFocused();
  });

  test('RW-08 a point is compared with the point before it too; a file opens in the editor from there', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs: 60 * 1000,', ' // mine');
    await app.saveWithKeyboard();

    await app.inMore('Look back');
    const back = lookBack(app.page);
    await back.bar.getByRole('button', { name: /before your edit by hand$/ }).click();
    // Against now: only the line written by hand differs.
    await expect(app.page.getByRole('region', { name: /^Then, at / }).locator('.lb-line.gone')).toHaveText([
      /windowMs: 60 \* 1000,$/,
    ]);
    await expect(app.page.getByRole('region', { name: 'Now', exact: true }).locator('.lb-line.new')).toHaveText([
      /windowMs: 60 \* 1000, \/\/ mine/,
    ]);

    // Against the point before: what the turn before it did, the agent's line.
    const versus = app.page.getByRole('group', { name: 'Compare with' });
    await versus.getByRole('button', { name: 'The point before' }).click();
    await expect(versus.getByRole('button', { name: 'The point before' })).toHaveAttribute('aria-pressed', 'true');
    await expect(back.files).toContainText(/One changed from \d\d:\d\d, the point before, to this one\./);
    const before = app.page.getByRole('region', { name: /^Before, at \d\d:\d\d$/ });
    const then = app.page.getByRole('region', { name: /^Then, at \d\d:\d\d$/ });
    await expect(before.locator('.lb-line.gone')).toHaveText([/limit: 5,/]);
    await expect(then.locator('.lb-line.new')).toHaveText([/limit: limits\.login,/]);
    // Going back is still to the point, measured against now.
    await expect(back.going).toContainText('Puts 1 file back as it was then.');
    expect(readIn(folder, DEMO_FILE)).toContain('// mine');

    // From the comparison with now, the file opens in the editor and looking back ends.
    await versus.getByRole('button', { name: 'Now', exact: true }).click();
    await app.page.getByRole('button', { name: 'Open in the editor' }).click();
    await expect(back.bar).toHaveCount(0);
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('// mine');
  });

  test('RW-09 looking back passes the accessibility rules in both themes', async ({ app, project, browserName }) => {
    // axe reads the markup and the styles every engine builds the same way: one engine is enough.
    test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs: 60 * 1000,', ' // mine');
    await app.saveWithKeyboard();
    await app.inMore('Look back');
    const back = lookBack(app.page);
    await back.bar.getByRole('button', { name: /the code before “Change the limit”$/ }).click();
    await expect(app.page.getByRole('region', { name: 'Now', exact: true }).locator('.lb-line')).not.toHaveCount(0);

    for (const theme of ['dark', 'light'] as const) {
      await app.page.evaluate((one) => {
        localStorage.setItem('ae.theme', one);
        document.documentElement.dataset.theme = one;
      }, theme);
      const found = await new AxeBuilder({ page: app.page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        // The terminal and the code editor are other people's components with their own ways of being read.
        .exclude('.xterm')
        .exclude('.cm-editor')
        .analyze();
      const problems = found.violations.flatMap((rule) =>
        rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
      );
      expect.soft(problems, theme).toEqual([]);
    }
  });
});
