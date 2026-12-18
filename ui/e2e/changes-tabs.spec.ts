import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  APP_FILE,
  APP_TEXT,
  DEMO_FILE,
  DEMO_TEXT,
  expect,
  pullTemplate,
  test,
  unique,
  writeIn,
  type App,
} from './support/fixtures';

const tabs = (app: App) => app.page.getByRole('group', { name: 'Which changes to show' });
/** The part of the Changes view that is on show. */
const shown = (app: App) => tabs(app).locator('[aria-pressed="true"]');
const commitButton = (app: App) => app.git.getByRole('button', { name: /^Commit \d+ files?/ });
const fileBox = (app: App, file: string) => app.git.getByRole('checkbox', { name: `Put ${file} into the commit` });
/** The middle of the view: what the part on show changes. */
const middle = (app: App) => app.page.locator('section.center:visible');

async function commit(app: App, message: string) {
  await app.git.getByRole('textbox', { name: 'Commit message' }).fill(message);
  await commitButton(app).click();
}

test.describe('Changes: three parts along the path of a change', () => {
  test('CT-01 CT-02 the view opens on what is not committed, follows a commit to the commits, and an undo back to the files', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    writeIn(folder, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    writeIn(folder, APP_FILE, `${APP_TEXT}\n// a note\n`);
    await app.showView('Changes');

    // Three parts, each with how much it holds; the first that holds something is on show.
    await expect(tabs(app).getByRole('button')).toHaveText(['Not committed2', 'Committed', 'Pushed']);
    await expect(shown(app)).toHaveText('Not committed2');
    // What is new since the last visit is apart from them.
    await expect(app.git.getByRole('button', { name: 'Since last visit' })).toHaveAttribute('aria-pressed', 'false');

    // A commit that leaves a file behind: the file is still to be looked at, and the commit is counted.
    await fileBox(app, APP_FILE).uncheck();
    await commit(app, 'Allow six attempts');
    await expect(tabs(app).getByRole('button')).toHaveText(['Not committed1', 'Committed1', 'Pushed']);
    await expect(shown(app)).toHaveText('Not committed1');

    // With everything committed the view goes on to the commits.
    await fileBox(app, APP_FILE).check();
    await commit(app, 'Describe the app');
    await expect(shown(app)).toHaveText('Committed2');
    await expect(app.git.locator('.git-commit:visible')).toHaveText([/^Describe the app/, /^Allow six attempts/]);
    await expect(app.git).toContainText('There is no remote to push them to.');
    await expect(app.git.getByRole('button', { name: 'Push', exact: true })).toHaveCount(0);
    // The middle shows what those commits change, and nothing else.
    await expect(middle(app).getByRole('heading', { level: 2 })).toHaveText('Committed, not pushed');
    await expect(middle(app)).toContainText('2 commits');
    await expect(middle(app).locator('.span-file')).toHaveText([new RegExp(APP_FILE), new RegExp(DEMO_FILE)]);
    await middle(app)
      .getByRole('button', { name: `Show ${DEMO_FILE}` })
      .click();
    await expect(app.diffRow('add', 'limit: 6,')).toBeVisible();
    await expect(middle(app)).toContainText('2 commits · 2 files');
    await expect(middle(app)).toContainText(
      'What the commits that are not pushed change, compared with where the branch left main.',
    );

    // An undo puts the newest commit back into the files; while a commit is left, the view stays with the commits.
    const newest = app.git.locator('.git-commit:visible').first();
    await newest.getByRole('button', { name: 'Undo' }).click();
    await expect(shown(app)).toHaveText('Committed1');
    await expect(tabs(app).getByRole('button').first()).toHaveText('Not committed1');
    // With the last one undone there is nothing left to push: back to the files.
    await app.git.locator('.git-commit:visible').getByRole('button', { name: 'Undo' }).click();
    await expect(shown(app)).toHaveText('Not committed2');
    await expect(commitButton(app)).toHaveText('Commit 2 files');

    // A part can be opened while it holds nothing, and says so.
    await tabs(app).getByRole('button', { name: 'Pushed' }).click();
    await expect(app.git).toContainText('There is no remote, so nothing can be pushed.');
    await expect(middle(app)).toContainText('Nothing is pushed yet.');
    await tabs(app)
      .getByRole('button', { name: /^Committed/ })
      .click();
    await expect(app.git).toContainText('No commits yet since main.');
  });

  test('CT-03 CT-04 a push with a request leads to the third part: the request under its name, the pipeline and what is pushed', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github' });
    shop.setPullTemplate(pullTemplate({ checks: 'passed' }));
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const task = await app.core.task(taskId);
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts',
      body: 'Closes #12.',
      state: 'OPEN',
      isDraft: false,
      author: { login: 'ann' },
      assignees: [],
      reviewRequests: [],
      labels: [],
      createdAt: '2026-11-10T08:00:00Z',
      updatedAt: '2026-11-12T19:05:30Z',
      url: `https://github.com/${shop.slug}/pull/128`,
      baseRefName: 'main',
      headRefName: task.branch,
      comments: [{ author: { login: 'ann' }, body: 'Ready for a look.', createdAt: '2026-11-11T10:00:00Z' }],
      reviews: [
        {
          author: { login: 'cy' },
          state: 'COMMENTED',
          body: 'Six is fine by me.',
          submittedAt: '2026-11-12T09:00:00Z',
        },
      ],
    });
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');

    // Committed and not pushed: the second part has the push, alone or with a request.
    await commit(app, 'Allow six attempts');
    await expect(shown(app)).toHaveText('Committed1');
    await expect(app.git.getByRole('heading', { name: '1 commit waits for a push' })).toBeVisible();
    await expect(app.git.getByRole('button', { name: 'Push', exact: true })).toBeVisible();
    expect(shop.remoteBranches()).toEqual([]);
    await app.git.getByRole('button', { name: 'Push and open a pull request' }).click();

    // Pushed, with its request: the third part is called by the request's name and is on show.
    await expect(shown(app)).toHaveText('PR #128');
    await expect(tabs(app).getByRole('button')).toHaveText(['Not committed', 'Committed', 'PR #128']);
    expect(shop.remoteBranches()).toEqual([task.branch]);
    await expect(app.request).toContainText('Number 128 · open');
    await expect(app.request.getByRole('heading', { name: 'Before it can merge' })).toBeVisible();
    // What was written under the request is in its panel, and is not said here a second time.
    await expect(app.git.getByRole('region', { name: 'Comments', exact: true })).toHaveCount(0);
    // What is pushed, commit by commit: it can only be reverted.
    const pushed = app.git.locator('.git-commit:visible');
    await expect(pushed).toHaveText([/^Allow six attempts/]);
    await expect(pushed.getByRole('button', { name: 'Revert' })).toBeVisible();
    await expect(pushed.getByRole('button', { name: 'Undo' })).toHaveCount(0);
    // The middle shows what a reviewer sees.
    await expect(middle(app).getByRole('heading', { level: 2 })).toHaveText('In PR #128');
    await expect(middle(app)).toContainText('compared with where the branch left main');
    await expect(app.diffRow('add', 'limit: 6,')).toBeVisible();

    // The other two parts hold nothing now, and say so.
    await tabs(app)
      .getByRole('button', { name: /^Committed/ })
      .click();
    await expect(app.git).toContainText('Every commit is pushed.');
    await expect(middle(app)).toContainText('Nothing waits for a push.');
    await tabs(app).getByRole('button', { name: 'Not committed' }).click();
    await expect(app.git.getByText('Everything is committed.')).toBeVisible();

    // A change made while another part is read does not pull the view away: it is counted on its part.
    await tabs(app).getByRole('button', { name: 'PR #128' }).click();
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 7,'));
    // Another program made it: the view learns of it when the window is come back to.
    await app.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(tabs(app).getByRole('button').first()).toHaveText('Not committed1');
    await expect(shown(app)).toHaveText('PR #128');
    // Only what is pushed is in the middle: the new line is not.
    await expect(app.diffRow('add', 'limit: 6,')).toBeVisible();
    await expect(app.diffRow('add', 'limit: 7,')).toHaveCount(0);
  });

  test('L-21 the second part says what waits for a push, shows the whole branch, opens one commit and pushes into the request', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github' });
    shop.setPullTemplate(pullTemplate({ checks: 'passed' }));
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const task = await app.core.task(taskId);
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts',
      body: 'Closes #12.',
      state: 'OPEN',
      isDraft: false,
      author: { login: 'ann' },
      assignees: [],
      reviewRequests: [],
      labels: [],
      createdAt: '2026-11-10T08:00:00Z',
      updatedAt: '2026-11-12T19:05:30Z',
      url: `https://github.com/${shop.slug}/pull/128`,
      baseRefName: 'main',
      headRefName: task.branch,
      comments: [],
      reviews: [],
    });
    // One commit is pushed into a request; the next one, of two files, is not.
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await commit(app, 'Allow six attempts');
    await expect(shown(app)).toHaveText('PR #128');
    writeIn(task.cwd, APP_FILE, `${APP_TEXT}\n// a note\n`);
    mkdirSync(path.join(task.cwd, 'src/limits'), { recursive: true });
    writeIn(task.cwd, 'src/limits/login.ts', 'export const login = 6;\n');
    await tabs(app)
      .getByRole('button', { name: /^Not committed/ })
      .click();
    // With the request open, a push goes into it, and there is no other to open.
    await expect(app.git.getByRole('radio', { name: 'Push', exact: true })).toBeChecked();
    await expect(app.git.getByText('goes into PR #128')).toBeVisible();
    await expect(app.git.getByRole('radio', { name: 'Push and open a pull request' })).toBeDisabled();
    await expect(app.git.getByText('PR #128 is open')).toBeVisible();
    await app.git.getByRole('radio', { name: 'Stop there' }).check();
    await expect(app.git.getByText('stays on this computer')).toBeVisible();
    await commit(app, 'Take the limits from config');
    await expect(shown(app)).toHaveText('Committed1');
    const newest = (await app.core.request<{ commits: { short: string }[] }>('git.state', { taskId })).commits[0]!;

    // The card: what waits, where it goes, and the push.
    const card = app.git.getByRole('region', { name: '1 commit waits for a push' });
    await expect(card).toContainText(`Not pushed${newest.short}`);
    await expect(card).toContainText('It is not on origin yet. A push adds it to PR #128.');
    await expect(card.getByRole('button', { name: 'Push', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Push, then open PR #128' })).toBeVisible();
    // With a request there is none to open.
    await expect(card.getByRole('button', { name: /^Push and open/ })).toHaveCount(0);
    await expect(card.getByRole('region', { name: 'Remote repository' })).toContainText('Pushes go to');

    // The branch, newest first: what waits, then what is pushed and where, then where it started.
    const branch = app.git.getByRole('region', { name: 'This branch · 2 commits since main' });
    const rows = branch.getByRole('listitem');
    await expect(rows).toHaveText([
      new RegExp(`^Take the limits from config${newest.short}Test, just now · 2 filesUndo$`),
      'Pushedin PR #128',
      /^✓Allow six attempts\w+Test, just now$/,
      'Started from main',
    ]);
    await expect(rows.nth(0).getByRole('img', { name: 'Not pushed' })).toBeVisible();
    await expect(rows.nth(2).getByRole('img', { name: 'Pushed' })).toBeVisible();
    // What is pushed is reverted under the request, not here.
    await expect(rows.nth(2).getByRole('button')).toHaveCount(1);

    // What the push sends, file by file, and the same in the middle.
    const files = app.git.getByRole('region', { name: 'What it changes · 2 files' });
    await expect(files.locator('.git-file')).toHaveText([/^src\/app\.ts\+2$/, /^src\/limits\/login\.ts\+1new$/]);
    await expect(middle(app).locator('.diff-head')).toContainText('1 commit · 2 files+3');
    await expect(middle(app)).toContainText(
      'What the commit that is not pushed changes, compared with what is pushed.',
    );

    // One commit of the branch opens on its own; back from it, the view is on the same part.
    await rows
      .nth(2)
      .getByRole('button', { name: /^Allow six attempts/ })
      .click();
    await expect(
      app.page.getByRole('region', { name: 'Commit' }).getByRole('heading', { name: 'Allow six attempts' }),
    ).toBeVisible();
    await app.page.getByRole('button', { name: 'Back to the changes' }).click();
    await expect(shown(app)).toHaveText('Committed1');

    // Pushed, the request is on show: it holds the new commit.
    await card.getByRole('button', { name: 'Push, then open PR #128' }).click();
    await expect(shown(app)).toHaveText('PR #128');
    expect(shop.git(['log', '--format=%s', '-1', task.branch!], shop.bare!)).toBe('Take the limits from config');
    await tabs(app)
      .getByRole('button', { name: /^Committed/ })
      .click();
    await expect(app.git.getByRole('heading', { name: 'Nothing waits for a push' })).toBeVisible();
    await expect(
      app.git.getByRole('region', { name: 'This branch · 2 commits since main' }).getByRole('img', { name: 'Pushed' }),
    ).toHaveCount(2);
  });

  test('L-22 what the commits change shows as a list or as a tree of folders that fold, and the choice is kept', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    writeIn(folder, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    writeIn(folder, APP_FILE, `${APP_TEXT}\n// a note\n`);
    mkdirSync(path.join(folder, 'docs/notes'), { recursive: true });
    writeIn(folder, 'docs/notes/todo.md', 'one\ntwo\n');
    await app.showView('Changes');
    await commit(app, 'Three files');
    await expect(shown(app)).toHaveText('Committed1');

    const files = app.git.getByRole('region', { name: 'What it changes · 3 files' });
    const as = files.getByRole('group', { name: 'Show the files as' });
    const rows = files.locator('.git-file');
    // A list first: each file with its folders.
    await expect(as.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveText([
      /^docs\/notes\/todo\.md\+2new$/,
      /^src\/app\.ts\+2$/,
      /^src\/middleware\/rateLimit\.ts\+1−1$/,
    ]);

    // A tree: folders first, a folder of one folder on one row, each saying how many of its files changed.
    await as.getByRole('button', { name: 'Tree' }).click();
    const folderRow = (name: string) => files.getByRole('button', { name: new RegExp(`^${name}\\s*\\d+ files?$`) });
    await expect(folderRow('docs/notes')).toHaveText('docs/notes1 file');
    await expect(folderRow('src')).toHaveText('src2 files');
    await expect(folderRow('middleware')).toHaveText('middleware1 file');
    // Its files keep their counts and marks, by name alone.
    await expect(rows).toHaveText(['todo.md+2new', 'rateLimit.ts+1−1', 'app.ts+2']);

    // A press on a file shows or hides its lines in the middle, as in the list.
    const appRow = files.getByRole('button', { name: /^app\.ts/ });
    await expect(appRow).toHaveAttribute('aria-expanded', 'false');
    await appRow.click();
    await expect(appRow).toHaveAttribute('aria-expanded', 'true');
    await expect(app.diffRow('add', '// a note')).toBeVisible();

    // A folder folds and opens.
    await folderRow('src').click();
    await expect(folderRow('src')).toHaveAttribute('aria-expanded', 'false');
    await expect(rows).toHaveText(['todo.md+2new']);
    await expect(folderRow('middleware')).toHaveCount(0);
    await folderRow('src').click();
    await expect(rows).toHaveCount(3);

    // The choice outlives a reload.
    await app.page.reload();
    await expect(shown(app)).toHaveText('Committed1');
    await expect(as.getByRole('button', { name: 'Tree' })).toHaveAttribute('aria-pressed', 'true');
    await expect(folderRow('src')).toBeVisible();
    await as.getByRole('button', { name: 'List' }).click();
    await expect(rows.first()).toHaveText(/^docs\/notes\/todo\.md/);
    expect(await app.page.evaluate(() => localStorage.getItem('ae.committed.as'))).toBeNull();
  });
});
