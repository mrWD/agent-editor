import { expect, type Locator } from '@playwright/test';
import type { App } from './app';
import type { TaskInfo } from './core';
import type { Project } from './project';

/** Starts a task on an issue through the core, as "Start" on Issues does, and waits for its first turn to end. */
export async function issueTask(app: App, projectId: string, key: string): Promise<TaskInfo> {
  const started = await app.core.request<{ id: string }>('issues.start', { projectId, key, agentId: 'mock' });
  await expect.poll(async () => (await app.core.task(started.id)).state, { timeout: 20_000 }).toBe('idle');
  return app.core.task(started.id);
}

/**
 * After "Start" on Issues: the list stays on screen (#121) and `where` (the issue's row or its panel)
 * leads to the new task. Opens it, as the user would, to go on in the task.
 */
export async function openStarted(app: App, where: Locator) {
  const open = where.getByRole('link', { name: 'Open task' });
  await expect(open).toBeVisible();
  await expect(app.page).toHaveURL(/#\/issues$/);
  await open.click();
  await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
}

/**
 * Gives a task's branch one commit more, pushes it, and says that it has pull request `number` on
 * the stand-in GitHub, as `template` (one of `pullTemplate`) has it.
 */
export function withPull(project: Project, task: TaskInfo, number: number, template: string) {
  project.git(['commit', '-q', '--allow-empty', '-m', `Work on ${task.title}`], task.cwd);
  project.git(['push', '-q', 'origin', task.branch!], task.cwd);
  project.setPullOf(task.branch!, number, template);
}
