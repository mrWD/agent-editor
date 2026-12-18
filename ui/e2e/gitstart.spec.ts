import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, type App, type Project } from './support/fixtures';

/**
 * Git started in a folder that had none, and a repository connected to a remote.
 * Every remote here is a bare repository in the test's own temp folder, and
 * "GitHub" is the `gh` stand-in: nothing leaves this machine.
 */

const NO_AGENT = 'No agent: I work by hand';
const NOTHING = 'This task works in a folder without git, so there is nothing to commit here';

/** Opens the folder of a project to be worked on by hand, and shows its Changes view. */
async function openByHand(app: App, folder: string): Promise<string> {
  const { page } = app;
  await app.openHome();
  await page.getByLabel('Agent', { exact: true }).selectOption({ label: NO_AGENT });
  await page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
  await page.getByLabel('Folder of the new project').fill(folder);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.waitForURL(/#\/task\/[^/]+\/code$/);
  const taskId = app.taskId();
  await app.showView('Changes');
  return taskId;
}

/** What a Python project leaves lying around: an environment, compiled files and a file of secrets. */
function addPythonLeftovers(project: Project) {
  project.write('venv/pyvenv.cfg', 'home = /usr/bin\n');
  project.write('venv/lib/site.py', 'x = 1\n');
  project.write('__pycache__/main.cpython-312.pyc', 'compiled');
  project.write('.env', 'KEY=1\n');
}

/** A bare repository in the core's own temp folder, to stand for a remote. */
function bareRepository(app: App, project: Project, name: string): string {
  const bare = path.join(app.core.root, 'remotes', `${name}.git`);
  mkdirSync(bare, { recursive: true });
  project.git(['init', '-q', '--bare', bare], app.core.root);
  return bare;
}

const branchesOf = (project: Project, bare: string) =>
  project.git(['branch', '--format=%(refname:short)'], bare).split('\n').filter(Boolean);

/** The block of the Changes column that says where pushes go. */
const remote = (app: App) => app.page.getByRole('region', { name: 'Remote repository' });

test.describe('Starting git and connecting a remote', () => {
  test('GS-01 GS-02 a folder without git gets git from the Changes view: what will happen is said first, the ticked lines become .gitignore, no commit is made, and the first commit is made as ever', async ({
    app,
    project,
  }) => {
    const plain = await project({ name: 'courses', git: false });
    rmSync(path.join(plain.dir, '.gitignore'));
    addPythonLeftovers(plain);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    await app.letAgentEdit('Change the limit');
    // Without git nobody knows how a file read before its first edit, so nothing is marked as changed.
    const changed = app.files.getByRole('button', { name: /^Changed/ });
    await expect(changed).toHaveText('Changed');

    // Before anything is done: the folder, the branch, and what would stay out of git.
    await app.showView('Changes');
    const { page } = app;
    await expect(page.getByRole('heading', { name: 'Nothing to commit here' })).toBeVisible();
    await expect(page.getByText(NOTHING)).toBeVisible();
    await expect(page.getByText(`Runs git init in ${plain.name}, on the branch main. No commit is made`)).toBeVisible();
    const offers = page.getByRole('group', { name: 'Leave out of git' });
    await expect(offers.getByRole('checkbox')).toHaveCount(3);
    await expect(offers).toContainText('venv/a Python environment');
    await expect(offers).toContainText('__pycache__/what Python compiled, made again on every run');
    await expect(offers).toContainText('.envmay hold passwords and keys');
    await expect(page.getByText('Written as .gitignore, 3 lines.')).toBeVisible();
    // A line that is unticked is not written.
    await offers.getByRole('checkbox', { name: /^\.env/ }).uncheck();
    await expect(page.getByText('Written as .gitignore, 2 lines.')).toBeVisible();
    expect(existsSync(path.join(plain.dir, '.git'))).toBe(false);
    expect(existsSync(path.join(plain.dir, '.gitignore'))).toBe(false);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

    await page.getByRole('button', { name: 'Start git here' }).click();

    // The view is the usual one now, with every file waiting and nothing committed.
    await expect(app.git).toBeVisible();
    await expect(app.git.locator('.git-branch')).toContainText('main');
    await expect(page.locator('.subbar')).toContainText('main');
    expect(plain.read('.gitignore')).toBe('__pycache__/\nvenv/\n');
    expect(() => plain.git(['rev-parse', '--verify', 'HEAD'])).toThrow();
    expect(plain.git(['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    const rows = app.git.locator('.git-file');
    await expect(rows.filter({ hasText: '.gitignore' })).toHaveCount(1);
    await expect(rows.filter({ hasText: '.env' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'README.md' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'venv/' })).toHaveCount(0);
    await expect(rows.filter({ hasText: '__pycache__' })).toHaveCount(0);
    await expect(app.git).toContainText('there is no commit yet, and the first one is yours');
    // There is no commit to put a file back to, so nothing can be reverted (and removed) yet.
    await expect(rows.filter({ hasText: 'README.md' }).getByRole('button', { name: 'Revert' })).toBeDisabled();
    // The task carries the branch, and what reads git for it follows: checkpoints are kept from now on.
    expect((await app.core.task(taskId)).branch).toBe('main');
    const points = await app.core.request<{ git: boolean }>('checkpoints.list', { taskId });
    expect(points.git).toBe(true);
    // The conversation says what was done.
    await expect(app.conversation).toContainText(`started git in${plain.name}`);
    await expect(app.conversation).toContainText('wrote a .gitignore with__pycache__/, venv/');

    // The first commit, the way commits are always made.
    await rows.filter({ hasText: '.env' }).getByRole('checkbox').uncheck();
    await app.commit('Start the project');
    expect(plain.git(['log', '--format=%s'])).toBe('Start the project');
    const committed = plain.git(['ls-files']).split('\n');
    expect(committed).toContain('README.md');
    expect(committed).toContain('.gitignore');
    expect(committed.some((file) => file.startsWith('venv/') || file.startsWith('__pycache__/'))).toBe(false);
    expect(committed).not.toContain('.env');
    // What that commit brought is shown, though the branch left no other.
    await app.showChanges('Committed');
    await expect(app.git).toContainText('What it changes');
    await expect(app.git.locator('.git-tab:not([hidden])')).toContainText('README.md');
    await expect(app.git).not.toContainText('is not known');

    // The files of the folder are nobody's changes for being new to git, before the first commit
    // and after it, the one that was left out of it included: only what is edited from now on is.
    await app.showView('Code');
    await app.comeBackToWindow();
    await expect(changed).toHaveText('Changed');
    await app.openFile('README.md');
    await app.typeAtEndOf('# Shop', ' by hand');
    await app.saveWithKeyboard();
    await expect(changed).toHaveText('Changed 1');
  });

  test('GS-03 a .gitignore that is there is kept as it is, and every task of the folder follows', async ({
    app,
    project,
  }) => {
    const plain = await project({ name: 'plain', git: false });
    const ignore = plain.read('.gitignore');
    addPythonLeftovers(plain);
    // An agent's task in the folder first, then the same folder opened by hand.
    await app.openHome();
    const first = await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    const byHand = await openByHand(app, plain.dir);
    expect(byHand).not.toBe(first);

    const { page } = app;
    await expect(page.getByText('The .gitignore of this folder is kept as it is.')).toBeVisible();
    await expect(page.getByRole('group', { name: 'Leave out of git' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Start git here' }).click();
    await expect(app.git).toBeVisible();
    expect(plain.read('.gitignore')).toBe(ignore);

    // The other task of the folder has git too, without being opened again.
    expect((await app.core.task(first)).branch).toBe('main');
    await app.openTask(first, 'changes');
    await expect(app.git).toBeVisible();
    await expect(app.git.locator('.git-file').filter({ hasText: 'README.md' })).toHaveCount(1);
  });

  test('GS-04 a folder inside a repository gets no repository of its own, and is told which folder holds it', async ({
    app,
    project,
  }) => {
    const outer = await project({ name: 'outer', git: false });
    outer.write('services/api/main.py', "print('hi')\n");
    // A repository without a commit: tasks of a folder inside it work in that folder, without git.
    outer.git(['init', '-q', '-b', 'main']);
    const inner = path.join(outer.dir, 'services', 'api');
    await openByHand(app, inner);

    const { page } = app;
    await expect(page.getByText(NOTHING)).toBeVisible();
    await expect(page.locator('.git-start-refusal')).toContainText(
      `This folder is already inside a git repository: ${outer.dir} holds it.`,
    );
    await expect(page.getByRole('button', { name: 'Start git here' })).toHaveCount(0);
    expect(existsSync(path.join(inner, '.git'))).toBe(false);
  });

  test('GS-05 GS-06 from a folder without git to a pushed branch: git is started, the first commit made, a remote connected after its address is checked, and the first push sets where the branch follows', async ({
    app,
    project,
  }) => {
    const plain = await project({ name: 'fresh', git: false });
    const bare = bareRepository(app, plain, `${plain.name}-origin`);
    await openByHand(app, plain.dir);
    const { page } = app;
    await page.getByRole('button', { name: 'Start git here' }).click();
    await expect(app.git).toBeVisible();

    // Right after the start: no remote, said where pushing is, with the way to get one.
    await expect(remote(app)).toContainText('Not connected to a remote repository, so nothing can be pushed.');
    await expect(app.git.getByText('this project has no remote')).toBeVisible();
    await app.commit('Start');
    await app.showChanges('Committed');
    await expect(app.git).toContainText('There is no remote to push it to.');
    // The dead end is a way on now.
    await app.git.getByRole('button', { name: 'Connect a remote repository' }).last().click();
    const address = page.getByRole('textbox', { name: 'Address of the repository' });
    await expect(address).toBeFocused();

    // Shape first: what git could take for an option, and what carries a secret, is refused before anything runs.
    await address.fill('--upload-pack=touch');
    await remote(app).getByRole('button', { name: 'Check the address' }).click();
    await expect(remote(app).getByRole('alert')).toContainText('An address cannot start with a dash');
    await address.fill('https://me:hunter2@example.com/a/b.git');
    await address.press('Enter');
    await expect(remote(app).getByRole('alert')).toContainText('This address has a password or a token in it.');
    await expect(remote(app).getByRole('button', { name: /^Connect it/ })).toHaveCount(0);
    expect(() => plain.git(['remote', 'get-url', 'origin'])).toThrow();

    // Then whether it answers. One that does not can be connected all the same…
    await address.fill(`${bare}-gone`);
    await address.press('Enter');
    await expect(remote(app).getByRole('status')).toContainText('It cannot be reached from here.');
    await expect(remote(app).getByRole('button', { name: 'Connect it anyway' })).toBeVisible();
    // …and typing another address forgets what was found for the last one.
    await address.fill(bare);
    await expect(remote(app).getByRole('status')).toHaveCount(0);
    await address.press('Enter');
    await expect(remote(app).getByRole('status')).toHaveText('It answers and is empty. The first push will fill it.');
    await remote(app).getByRole('button', { name: 'Connect it', exact: true }).click();

    // Connected, and nothing was pushed by that.
    await expect(remote(app)).toContainText(`Pushes go to ${bare}`);
    expect(plain.git(['remote', 'get-url', 'origin'])).toBe(bare);
    expect(branchesOf(plain, bare)).toEqual([]);
    // Worked on by hand, the task has no conversation: its pane keeps what was done.
    await expect(page.getByRole('complementary', { name: /^What was done in this task/ })).toContainText(
      'connected the remote',
    );
    await expect(app.git).toContainText('1 commit waits for a push');

    // The first push of the new branch goes through the button that was always there.
    await app.git.getByRole('button', { name: 'Push', exact: true }).click();
    await expect(app.git).toContainText('Every commit is pushed.');
    expect(branchesOf(plain, bare)).toEqual(['main']);
    expect(plain.git(['rev-parse', 'main'], bare)).toBe(plain.git(['rev-parse', 'HEAD']));
    expect(plain.git(['rev-parse', '--abbrev-ref', 'main@{upstream}'])).toBe('origin/main');
  });

  test('GS-07 GS-08 a remote that is there is shown without what is secret and changed only after asking twice; one that already has commits is said so', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'bare' });
    // Another repository that has a history of its own on the same branch.
    const other = await project({ name: 'other', remote: 'bare' });
    other.git(['push', '-q', 'origin', 'main']);
    // The address as somebody wrote it by hand once, with a password in it: it is never shown.
    shop.git(['remote', 'set-url', 'origin', 'https://me:hunter2@example.invalid/e2e/shop.git']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.showView('Changes');
    await app.showChanges('Committed');

    await expect(remote(app)).toContainText('Pushes go to https://example.invalid/e2e/shop.git');
    await expect(app.page.locator('body')).not.toContainText('hunter2');
    await remote(app).getByRole('button', { name: 'Change', exact: true }).click();
    const address = app.page.getByRole('textbox', { name: 'The new address' });
    await address.fill(other.bare!);
    await address.press('Enter');
    // Its commits are not this folder's: said before anything is connected, with what a push would run into.
    await expect(remote(app).getByRole('status')).toContainText(
      'It answers and already has commits (`main`) that this folder does not have.',
    );
    // The first press asks; only the second changes it.
    await remote(app).getByRole('button', { name: 'Change to this address' }).click();
    expect(readFileSync(path.join(shop.dir, '.git', 'config'), 'utf8')).toContain('hunter2');
    await remote(app).getByRole('button', { name: 'Really change where pushes go?' }).click();
    await expect(remote(app)).toContainText(`Pushes go to ${other.bare}`);
    expect(
      execFileSync('git', ['-C', folder, 'remote', 'get-url', 'origin'], {
        env: app.core.env,
        encoding: 'utf8',
      }).trim(),
    ).toBe(other.bare);
    await expect(app.conversation).toContainText('changed the remote to');
  });

  test('GS-09 with gh signed in a repository is made on GitHub only on the press, private unless chosen otherwise, and connected without a push', async ({
    app,
    project,
  }) => {
    const shop = await project({ name: 'made' });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.letAgentEdit('Change the limit');
    await app.showView('Changes');
    await app.commit('Change the limit');
    await app.showChanges('Committed');
    await remote(app).getByRole('button', { name: 'Connect a remote repository' }).click();

    const github = remote(app).getByRole('group', { name: 'Or make a new repository on GitHub' });
    await expect(github.getByRole('textbox', { name: 'Its name' })).toHaveValue(shop.name);
    await expect(github.getByRole('radio', { name: /^Private/ })).toBeChecked();
    // The choice is said on the button before it is pressed.
    await github.getByRole('radio', { name: /^Public/ }).check();
    await expect(github.getByRole('button', { name: 'Create a public repository on GitHub' })).toBeVisible();
    await github.getByRole('radio', { name: /^Private/ }).check();
    // A name GitHub would not take cannot be sent.
    await github.getByRole('textbox', { name: 'Its name' }).fill('my shop');
    await expect(github.getByRole('button', { name: 'Create a private repository on GitHub' })).toBeDisabled();
    await github.getByRole('textbox', { name: 'Its name' }).fill(shop.name);
    const made = () => app.core.calls('gh').filter((call) => call.startsWith('repo create'));
    expect(made()).toEqual([]);

    // Asked twice, as everything that reaches outside is.
    await github.getByRole('button', { name: 'Create a private repository on GitHub' }).click();
    expect(made()).toEqual([]);
    await github.getByRole('button', { name: `Really create ${shop.name} on GitHub, private?` }).click();
    const where = `https://github.com/e2e/${shop.name}.git`;
    await expect(remote(app)).toContainText(`Pushes go to ${where}`);
    expect(made()).toEqual([`repo create ${shop.name} --private`]);
    expect(shop.git(['config', '--get', 'remote.origin.url'])).toBe(where);
    // The "repository on GitHub" is a folder of the test's own, and nothing was pushed to it.
    const bare = path.join(app.core.root, 'remotes', `${shop.name}.git`);
    expect(shop.git(['config', '--global', '--get', `url.${bare}.insteadOf`])).toBe(where);
    expect(branchesOf(shop, bare)).toEqual([]);

    // The first push of the task's branch goes the usual way, to the new remote.
    await app.git.getByRole('button', { name: 'Push', exact: true }).click();
    await expect(app.git).toContainText('Every commit is pushed.');
    const branch = (await app.core.task(taskId)).branch!;
    expect(branchesOf(shop, bare)).toEqual([branch]);
  });
});
