import { getPipeline } from './ci';
import { fixChecksPrompt } from './details';
import { requests } from './requests';
import { sendPrompt } from './store';

/**
 * Tells the agent of a task which jobs of its request's pipeline failed, read from the host, and
 * asks it to fix them and push. Without the pipeline the agent is told that the checks failed, and
 * finds out which itself. Home's "Ask agent to fix" and the preview of a request both ask this way.
 */
export async function askToFixChecks(taskId: string): Promise<void> {
  const gitlab = requests[taskId]?.request.url.includes('/merge_requests/') ?? false;
  const word = gitlab ? 'merge request' : 'pull request';
  let host = gitlab ? 'GitLab' : 'GitHub';
  let failed: { name: string; stage: string; url: string }[] = [];
  try {
    const ci = await getPipeline(taskId);
    host = ci.host || host;
    failed = (ci.pipeline?.runs ?? [])
      .flatMap((run) => run.jobs)
      .filter((job) => job.state === 'failed' && !job.allowedToFail)
      .map((job) => ({ name: job.name, stage: job.stage, url: job.url }));
  } catch {
    // Without the pipeline the agent is told that the checks failed, and finds out which itself.
  }
  await sendPrompt(taskId, fixChecksPrompt(failed, word, host));
}
