import { readIn, expect, test, writeIn } from './support/fixtures';
import { issueTask } from './support/issueTasks';

test.describe('A task moved to another folder', () => {
  test('MV-01 a task of one project moves to another: its folder, branch and screen change, and the agent is told', async ({
    app,
    project,
  }) => {
    const back = await project();
    const front = await project();
    await app.addProject(back.dir);
    const frontId = await app.addProject(front.dir);
    await app.page.goto(`${app.core.url}/#/`);
    const taskId = await app.createTask({ text: 'The login page shows no error', project: back.name });
    const before = await app.core.task(taskId);
    writeIn(before.cwd, 'notes.txt', 'started here\n');

    // From the head of the task: the folder is picked, the agent is told, the old work is kept.
    const subbar = app.page.locator('.subbar');
    await expect(subbar.locator('.project')).toHaveText(back.name);
    await subbar.getByRole('button', { name: 'Move…' }).click();
    const ask = app.page.getByRole('dialog', { name: 'Move the task to another folder' });
    await expect(ask).toContainText(`It works in ${back.name} now.`);
    await ask.getByRole('combobox', { name: 'Folder' }).selectOption({ label: front.name });
    await expect(ask.getByRole('checkbox', { name: /Tell the agent now/ })).toBeChecked();
    await expect(ask.getByRole('checkbox', { name: /Throw away what was done/ })).not.toBeChecked();
    await ask.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(ask).toHaveCount(0);

    // The screen is the new folder's; the conversation says what happened, and the agent works there.
    await expect(subbar.locator('.project')).toHaveText(front.name);
    await expect(app.conversation).toContainText(`The task moved from ${back.name} to ${front.name}`);
    await expect(app.conversation).toContainText('This task has moved to another folder');
    await app.turnEnds();
    const after = await app.core.task(taskId);
    expect(after.projectId).toBe(frontId);
    expect(after.cwd).not.toBe(before.cwd);
    expect(after.branch).toMatch(/^task\//);
    // What was done in the first folder stays there.
    expect(readIn(before.cwd, 'notes.txt')).toBe('started here\n');

    // From Home: the card offers it, and so does the task's menu, where there is a folder to move to.
    await app.goHome();
    const card = app.stageRow('Your turn', 'The login page shows no error');
    await card.getByRole('button', { name: 'Move…' }).click();
    // It offers every project but the task's own, and opens on the first of them. The core may hold
    // projects of the tests before this one, so which that is, is read from the core.
    const others = (await app.core.request<{ id: string; name: string }[]>('projects.list', {})).filter(
      (one) => one.id !== frontId,
    );
    expect(others.map((one) => one.name)).toContain(back.name);
    const folders = ask.getByRole('combobox', { name: 'Folder' });
    await expect(folders.getByRole('option')).toHaveText([...others.map((one) => one.name), 'Another folder…']);
    await expect(folders).toHaveValue(others[0]!.id);
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toHaveCount(0);
  });

  test('MV-02 the row of an issue with a task has the folder it works in; another picked there moves the task', async ({
    app,
    project,
  }) => {
    const back = await project({ remote: 'github', issues: [{ number: 12, title: 'The role list needs filters' }] });
    const front = await project();
    const backId = await app.addProject(back.dir);
    const frontId = await app.addProject(front.dir);
    const task = await issueTask(app, backId, '#12');
    await app.page.goto(`${app.core.url}/#/issues`);

    const row = app.page.locator('.issue-row', { hasText: 'The role list needs filters' });
    const place = row.getByRole('combobox', { name: 'Folder of the task The role list needs filters' });
    await expect(place).toHaveValue(backId);
    await place.selectOption({ label: front.name });
    // The dialog asks first, on the folder picked; until then the row says where the task works.
    const ask = app.page.getByRole('dialog', { name: 'Move the task to another folder' });
    await expect(ask.getByRole('combobox', { name: 'Folder' })).toHaveValue(frontId);
    await expect(place).toHaveValue(backId);
    await ask.getByRole('checkbox', { name: /Tell the agent now/ }).uncheck();
    await ask.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(place).toHaveValue(frontId);
    expect((await app.core.task(task.id)).projectId).toBe(frontId);

    // Cancelled, nothing moves.
    await place.selectOption({ label: back.name });
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(place).toHaveValue(frontId);
    expect((await app.core.task(task.id)).projectId).toBe(frontId);
  });

  test('MV-03 a task moves to a folder that is no project yet: it becomes one, and its own folder is refused', async ({
    app,
    project,
  }) => {
    const back = await project();
    const elsewhere = await project();
    const backId = await app.addProject(back.dir);
    await app.page.goto(`${app.core.url}/#/`);
    const taskId = await app.createTask({ text: 'The upload stops at 10 MB', project: back.name });

    const subbar = app.page.locator('.subbar');
    await subbar.getByRole('button', { name: 'Move…' }).click();
    const ask = app.page.getByRole('dialog', { name: 'Move the task to another folder' });
    await ask.getByRole('combobox', { name: 'Folder' }).selectOption({ label: 'Another folder…' });
    const typed = ask.getByRole('textbox', { name: 'Folder to move the task to' });
    await ask.getByRole('checkbox', { name: /Tell the agent now/ }).uncheck();
    await ask.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(ask.getByRole('alert')).toHaveText(/Give the folder to move the task to/);

    // Its own folder is where it works already.
    await typed.fill(back.dir);
    await ask.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(ask.getByRole('alert')).toHaveText(`The task works in ${back.name} already. Pick another folder.`);

    await typed.fill(elsewhere.dir);
    await ask.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(subbar.locator('.project')).toHaveText(elsewhere.name);
    const projects = await app.core.request<{ id: string; name: string }[]>('projects.list', {});
    const added = projects.find((one) => one.name === elsewhere.name)!;
    expect((await app.core.task(taskId)).projectId).toBe(added.id);
    expect(added.id).not.toBe(backId);
  });
});
