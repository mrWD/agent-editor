import { readIn, expect, test, writeIn } from './support/fixtures';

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
    await expect(ask.getByRole('combobox', { name: 'Folder' })).toHaveValue(
      (await app.core.request<{ id: string; name: string }[]>('projects.list', {})).find(
        (one) => one.name === back.name,
      )!.id,
    );
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toHaveCount(0);
  });
});
