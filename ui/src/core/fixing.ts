/** Asking the agent of a task to fix the checks of its request, with what the host says of them. */

import { brokenJobs, getPipeline, jobLog } from './ci';
import { fixChecksPrompt, type FailedJob } from './details';
import { sendPrompt } from './store';

/** The logs of this many failed jobs go with the message: the rest are named, with their pages. */
const MOST_LOGS = 3;
/** The lines from the end of each log that go with it. */
const LOG_LINES = 40;

/** What a job printed last, or nothing where its log cannot be read: its page is in the message all the same. */
async function endOfLog(taskId: string, id: string): Promise<string | undefined> {
  try {
    return (await jobLog(taskId, id)).split('\n').slice(-LOG_LINES).join('\n');
  } catch {
    return undefined;
  }
}

/** Tells the agent which jobs of its request's pipeline failed and what they printed, read from the host now, and asks it to fix them. */
export async function askToFixChecks(taskId: string, url: string): Promise<void> {
  const gitlab = url.includes('/merge_requests/');
  const word = gitlab ? 'merge request' : 'pull request';
  let host = gitlab ? 'GitLab' : url.includes('/pull-requests/') ? 'Bitbucket' : 'GitHub';
  let failed: FailedJob[] = [];
  try {
    const ci = await getPipeline(taskId);
    host = ci.host || host;
    failed = await Promise.all(
      brokenJobs(ci).map(async (job, at) => ({
        name: job.name,
        stage: job.stage,
        url: job.url,
        log: ci.can.readLog && at < MOST_LOGS ? await endOfLog(taskId, job.id) : undefined,
      })),
    );
  } catch {
    // Without the pipeline the agent is told that the checks failed, and finds out which itself.
  }
  await sendPrompt(taskId, fixChecksPrompt(failed, word, host));
}
