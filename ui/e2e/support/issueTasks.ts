import { expect } from '@playwright/test';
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
 * Gives a task's branch one commit more, pushes it, and says that it has pull request `number` on
 * the stand-in GitHub, as `template` (one of `pullTemplate`) has it.
 */
export function withPull(project: Project, task: TaskInfo, number: number, template: string) {
  project.git(['commit', '-q', '--allow-empty', '-m', `Work on ${task.title}`], task.cwd);
  project.git(['push', '-q', 'origin', task.branch!], task.cwd);
  project.setPullOf(task.branch!, number, template);
}
