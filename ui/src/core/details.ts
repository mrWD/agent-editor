/**
 * An issue or a merge request in full, as the core reads it from the tracker,
 * and the words the side panel makes of it. Nothing here asks the core.
 */

import { brokenJobs, summary, type CiInfo, type Started } from './ci';
import type { ReviewComment } from './store';
import { trackerName, type Tracker } from './trackers';

export type DetailNote = {
  author: string;
  at: number;
  /** What it says, in Markdown. */
  body: string;
  kind: 'comment' | 'review';
  /** For a review: "approved", "asked for changes". For a comment on a line: the file. Else empty. */
  about: string;
};

export type Detail = {
  source: Tracker;
  /** How people call it: `#12`, `!48`, `APP-214`. */
  key: string;
  title: string;
  url: string;
  state: string;
  draft: boolean;
  author: string;
  assignees: string[];
  reviewers: string[];
  labels: string[];
  createdAt: number;
  updatedAt: number;
  /** The description, in Markdown. */
  body: string;
  links: { title: string; url: string }[];
  /** What was written under it, oldest first. */
  notes: DetailNote[];
  /** For a request: the branch it comes from and the one it goes into. */
  branch: string | null;
  base: string | null;
};

/**
 * The address a picture of a tracker is shown from: the core fetches it with the user's own
 * sign-in, since the tracker gives it to nobody else. Whether the address is the tracker's own is
 * the core's to judge; one that is not comes back as no picture.
 */
export function pictureFrom(projectId: string): (src: string) => string {
  return (src) => `/api/tracker/picture?project=${encodeURIComponent(projectId)}&src=${encodeURIComponent(src)}`;
}

/** "Ann and Bob", "Ann, Bob and Cy": names as a person lists them. */
export function listed(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Who is on a request, a piece for each kind: who wrote it, who has it, who reviews it. */
export function peopleLines(detail: Pick<Detail, 'author' | 'assignees' | 'reviewers'>): string[] {
  const lines: string[] = [];
  if (detail.author) lines.push(`Opened by ${detail.author}`);
  if (detail.assignees.length > 0) lines.push(`Assigned to ${listed(detail.assignees)}`);
  if (detail.reviewers.length > 0)
    lines.push(`${listed(detail.reviewers)} ${detail.reviewers.length === 1 ? 'reviews' : 'review'}`);
  return lines;
}

/** The line under the title of an issue: who opened it, who has it, and whose it is: "Ann opened it · assigned to Bob · team APP". */
export function issueFrom(detail: Pick<Detail, 'author' | 'assignees' | 'key' | 'source'>, project: string): string {
  const prefix = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(detail.key)?.[1];
  const place =
    prefix && detail.source === 'linear'
      ? `team ${prefix}`
      : prefix && detail.source === 'jira'
        ? `project ${prefix}`
        : project;
  return [
    detail.author ? `${detail.author} opened it` : '',
    detail.assignees.length > 0 ? `assigned to ${listed(detail.assignees)}` : 'nobody is assigned',
    place,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The colour of an issue's state. Trackers let people name their states, so it goes by the words most of them use. */
export function issueTone(state: string): 'going' | 'ready' | 'wait' {
  if (/progress|review|started|doing|develop|testing/i.test(state)) return 'going';
  if (/done|closed|completed|resolved|merged|released/i.test(state)) return 'ready';
  return 'wait';
}

/** How the request of an issue stands, to end the sentence "Its merge request !48 …". */
export function requestStands(known: {
  request: {
    state: 'open' | 'merged' | 'closed';
    draft: boolean;
    mergeable: boolean | null;
    checks: { state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed'; failed: number };
    review: 'approved' | 'changes_requested' | 'review_required' | 'none';
  };
  ready: boolean;
}): string {
  const { request } = known;
  if (request.state === 'merged') return 'is merged';
  if (request.state === 'closed') return 'was closed without merging';
  if (request.checks.state === 'failed') {
    return request.checks.failed > 1 ? `fails ${request.checks.failed} checks` : 'fails a check';
  }
  if (request.mergeable === false) return 'has conflicts';
  if (request.draft) return 'is a draft';
  if (request.review === 'changes_requested') return 'waits for changes';
  if (request.checks.state === 'waiting') return 'has a job that waits to be started';
  if (request.checks.state === 'pending') return 'runs its checks';
  if (known.ready) return 'is ready to merge';
  return request.review === 'review_required' ? 'waits for a review' : 'is open';
}

/** The letters in the ring before what a person wrote: "JB" for "Jonas Berg", "A" for "ann". */
export function initials(name: string): string {
  const words = name.split(/[\s._-]+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  return words
    .slice(0, 2)
    .map((word) => [...word][0]!.toLocaleUpperCase())
    .join('');
}

/** Where a link leads, by the name people know the place by: "Figma", "GitHub", or the server's own name. */
export function linkPlace(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
  const known: [RegExp, string][] = [
    [/(^|\.)figma\.com$/, 'Figma'],
    [/(^|\.)github\.com$/, 'GitHub'],
    [/(^|\.)gitlab\./, 'GitLab'],
    [/(^|\.)bitbucket\./, 'Bitbucket'],
    [/(^|\.)linear\.app$/, 'Linear'],
    [/(^|\.)atlassian\.net$/, 'Atlassian'],
    [/(^|\.)notion\.(so|site)$/, 'Notion'],
    [/(^|\.)slack\.com$/, 'Slack'],
    [/(^|\.)docs\.google\.com$/, 'Google Docs'],
    [/(^|\.)sentry\.io$/, 'Sentry'],
  ];
  return known.find(([where]) => where.test(host))?.[1] ?? host;
}

/**
 * What was written under a request apart from the comments on lines that are still open. GitLab lists
 * those among the rest, and they are shown on their own: nobody should read them twice.
 */
export function apartFrom(notes: DetailNote[], open: Pick<ReviewComment, 'path' | 'body'>[]): DetailNote[] {
  return notes.filter(
    (note) =>
      note.kind !== 'comment' ||
      note.about === '' ||
      !open.some((one) => one.path === note.about && one.body.trim() === note.body.trim()),
  );
}

/** "3 comments", "1 comment and 2 reviews": what was written under it, counted. */
export function notesWords(notes: DetailNote[]): string {
  const comments = notes.filter((note) => note.kind === 'comment').length;
  const reviews = notes.length - comments;
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts = [
    comments > 0 ? count(comments, 'comment', 'comments') : '',
    reviews > 0 ? count(reviews, 'review', 'reviews') : '',
  ];
  return parts.filter(Boolean).join(' and ') || 'Nobody has written under it';
}

/** What stands beside the author of a note: what a reviewer decided, or the file a comment is about. */
export function noteAbout(note: Pick<DetailNote, 'kind' | 'about'>): string {
  if (note.about === '') return '';
  return note.kind === 'review' ? note.about : `on ${note.about}`;
}

/** One thing that stands between a request and its merge: how it stands, what it is about, and a word on it. */
export type Gate = { state: 'good' | 'wait' | 'bad'; title: string; note: string };

/** What the host says stands between a request and its merge: conflicts, its checks and its review. */
export function gateOf(
  request: {
    mergeable: boolean | null;
    checks: {
      state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed';
      passed: number;
      failed: number;
      pending: number;
    };
    review: 'approved' | 'changes_requested' | 'review_required' | 'none';
  },
  host: string,
): Gate[] {
  const { checks } = request;
  return [
    {
      state: request.mergeable === false ? 'bad' : request.mergeable === null ? 'wait' : 'good',
      title: 'Conflicts',
      note:
        request.mergeable === false
          ? 'It conflicts with its target. Update the branch.'
          : request.mergeable === null
            ? `${host} is still working it out`
            : 'None',
    },
    {
      state:
        checks.state === 'failed' ? 'bad' : checks.state === 'pending' || checks.state === 'waiting' ? 'wait' : 'good',
      title: 'Checks',
      note:
        checks.state === 'none'
          ? 'This project runs no checks on requests'
          : checks.state === 'waiting'
            ? 'A manual job waits for someone to start it'
            : `${checks.passed} passed${checks.failed ? `, ${checks.failed} failed` : ''}${checks.pending ? `, ${checks.pending} running` : ''}`,
    },
    {
      state: request.review === 'changes_requested' ? 'bad' : request.review === 'review_required' ? 'wait' : 'good',
      title: 'Review',
      note: {
        approved: 'Approved',
        changes_requested: 'Changes were asked for',
        review_required: 'Waiting for a review',
        none: 'Not required',
      }[request.review],
    },
  ];
}

/** The line of the pipeline when it failed: which jobs, and how the others stand. "e2e failed · 46 passed, 2 skipped". */
export function pipelineFailed(info: CiInfo | null): string {
  const broken = new Set(brokenJobs(info));
  if (!info || broken.size === 0) return '';
  const names = [...broken].map((job) => job.name);
  const failed = names.length <= 2 ? listed(names) : `${names.length} jobs`;
  const others = (info.pipeline?.runs ?? []).flatMap((run) => run.jobs).filter((job) => !broken.has(job));
  return [`${failed} failed`, others.length > 0 ? summary(others, info.host) : ''].filter(Boolean).join(' · ');
}

/** The line of the review: what was decided and by whom, who is waited for, and how many threads are still open. */
export function reviewWords(
  review: 'approved' | 'changes_requested' | 'review_required' | 'none',
  who: { reviewers: string[]; approvedBy: string[]; threads: number },
): string {
  const threads = who.threads > 0 ? `${who.threads} ${who.threads === 1 ? 'thread' : 'threads'} open` : '';
  const approved = who.approvedBy.length > 0 ? `approved by ${listed(who.approvedBy)}` : '';
  const stands = {
    approved: approved ? approved.replace(/^a/, 'A') : 'Approved',
    changes_requested: 'Changes were asked for',
    review_required: who.reviewers.length > 0 ? `Waits for ${listed(who.reviewers)}` : 'Waiting for a review',
    none: 'Not required',
  }[review];
  return [stands, review === 'approved' ? '' : approved, threads].filter(Boolean).join(' · ');
}

/** How a request is called where it lives, by its address: "MR !48" on GitLab, "PR #128" on GitHub and Bitbucket. */
export function requestName(request: { number: number; url: string }): string {
  return request.url.includes('/merge_requests/') ? `MR !${request.number}` : `PR #${request.number}`;
}

/** What a request is called where it lives: a merge request on GitLab, a pull request on the others. */
export function requestKind(source: Detail['source']): string {
  return source === 'gitlab' ? 'Merge request' : 'Pull request';
}

/**
 * What the head of a panel says first: a chip with how it stands, what it waits for in words,
 * and a sentence on what clears it. `ready`: nothing stands in the way; `wait`: something is on
 * its way or the request is over; `bad`: someone must act; `failed`: something broke.
 */
export type Standing = { tone: 'ready' | 'wait' | 'bad' | 'failed'; chip: string; title: string; hint: string };

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * Where the request of a task stands, as its host and this computer say. The order is the request
 * card's (see `verdictOf`): a draft first, then what failed, then what is still on its way.
 * `here` is how the checks of this computer stand; `ready` is the core's word that it can merge;
 * `waiting` the jobs of its pipeline that wait for a person, and `failed` the names of those that
 * failed, when the pipeline was read.
 */
export function standingOf(
  request: {
    state: 'open' | 'merged' | 'closed';
    draft: boolean;
    mergeable: boolean | null;
    checks: {
      state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed';
      passed: number;
      failed: number;
      pending: number;
    };
    review: 'approved' | 'changes_requested' | 'review_required' | 'none';
  },
  here: { failed?: number; running?: number } | null | undefined,
  ready: boolean,
  host: string,
  target: string,
  waiting: Waiting | null = null,
  failed: string[] = [],
): Standing {
  const failedHere = here?.failed ?? 0;
  const runningHere = here?.running ?? 0;
  const { checks } = request;
  const cannot = 'Can’t merge';
  if (request.state === 'merged')
    return { tone: 'ready', chip: 'Merged', title: 'Merged', hint: `It is in ${target}.` };
  if (request.state === 'closed') {
    return { tone: 'wait', chip: 'Closed', title: 'Closed without merging', hint: 'Nothing waits on it.' };
  }
  if (request.draft) {
    return {
      tone: 'bad',
      chip: 'Draft',
      title: 'Waits for you to mark it as ready',
      hint: 'A draft cannot merge. Reviewers are told about it once it is ready.',
    };
  }
  if (failedHere > 0) {
    return {
      tone: 'failed',
      chip: 'Failed',
      title: `${counted(failedHere, 'check fails', 'checks fail')} here`,
      hint: 'The Checks view of the task says what failed. Fix it, or turn that check off there.',
    };
  }
  if (request.mergeable === false) {
    return {
      tone: 'failed',
      chip: cannot,
      title: `Conflicts with ${target}`,
      hint: `Update the branch from ${target}, then push.`,
    };
  }
  if (checks.state === 'failed') {
    const several = failed.length > 1;
    // By name while they are few: "The e2e job", "The e2e and lint jobs", "7 jobs".
    const named = failed.length <= 2 ? `The ${listed(failed)} ${several ? 'jobs' : 'job'}` : `${failed.length} jobs`;
    return {
      tone: 'failed',
      chip: 'Failed',
      title:
        failed.length > 0
          ? `${named} failed. It cannot merge until ${several ? 'they pass' : 'it passes'}.`
          : `${counted(checks.failed, 'check fails', 'checks fail')} on ${host}`,
      hint: 'Checks lists the jobs. A failed one runs again with one press.',
    };
  }
  if (request.review === 'changes_requested') {
    return {
      tone: 'bad',
      chip: cannot,
      title: 'Waits for the changes reviewers asked for',
      hint: 'The comments say what. The agent can address them.',
    };
  }
  // Jobs held for a person are no checks on their way: nothing moves until someone lets them go.
  if (waiting?.holds) {
    const jobs = (end: string) => `${waiting.count} ${waiting.count === 1 ? `job waits${end}` : `jobs wait${end}`}`;
    if (waiting.act === 'start') {
      return {
        tone: 'bad',
        chip: 'Waiting',
        title: `${waiting.count} manual ${waiting.count === 1 ? 'job waits' : 'jobs wait'} for you`,
        hint: `The pipeline goes on once ${waiting.count === 1 ? 'it is' : 'they are'} started.`,
      };
    }
    return waiting.act === 'approve'
      ? {
          tone: 'bad',
          chip: 'Waiting',
          title: jobs(' for your approval'),
          hint: `${waiting.count === 1 ? 'It runs' : 'They run'} once you approve.`,
        }
      : {
          tone: 'wait',
          chip: 'Waiting',
          title: jobs(' for an approval'),
          hint: `Only the reviewers of the environment may give it, on ${host}.`,
        };
  }
  // The pipeline stopped at a manual job, and its jobs were not read: still the user's to start.
  if (checks.state === 'waiting') {
    return {
      tone: 'bad',
      chip: 'Waiting',
      title: `A manual job waits for you on ${host}`,
      hint: 'The pipeline goes on once it is started, from Checks.',
    };
  }
  if (checks.state === 'pending') {
    return {
      tone: 'wait',
      chip: 'Waiting',
      title: `Waits for the checks on ${host}`,
      hint: `${counted(checks.pending, 'is', 'are')} still running.`,
    };
  }
  if (runningHere > 0) {
    return {
      tone: 'wait',
      chip: 'Waiting',
      title: 'Waits for the checks here',
      hint: `${counted(runningHere, 'check is', 'checks are')} still running on this computer.`,
    };
  }
  if (!ready) {
    return {
      tone: 'wait',
      chip: 'Waiting',
      title: `Waits for ${host}`,
      hint: 'It is still working out whether the request can merge.',
    };
  }
  return {
    tone: 'ready',
    chip: 'Ready',
    title: 'Ready to merge',
    hint:
      request.review === 'review_required'
        ? `${host} still asks for a review: it may refuse the merge without one.`
        : 'Nothing stands in the way.',
  };
}

/**
 * Where a request stands when no task here is on its branch: only what the tracker said of it as a
 * whole is known, so its checks and its review are left to the tracker's own page.
 */
export function standingOfDetail(detail: Pick<Detail, 'source' | 'state' | 'draft' | 'reviewers'>): Standing {
  const tracker = trackerName[detail.source];
  const state = detail.state.toLowerCase();
  const elsewhere = `No task here is on its branch: whether it can merge is said on ${tracker}.`;
  if (state === 'merged') return { tone: 'ready', chip: 'Merged', title: 'Merged', hint: '' };
  if (state === 'closed') return { tone: 'wait', chip: 'Closed', title: 'Closed without merging', hint: '' };
  if (detail.draft) return { tone: 'bad', chip: 'Draft', title: 'Waits to be marked as ready', hint: elsewhere };
  return {
    tone: 'wait',
    chip: 'Open',
    title: detail.reviewers.length > 0 ? `Waits for a review by ${listed(detail.reviewers)}` : `Open on ${tracker}`,
    hint: elsewhere,
  };
}

/** What the agent is told when it is asked to deal with reviewers' comments. */
export function fixPrompt(comments: ReviewComment[], word: string): string {
  const one = (comment: ReviewComment) =>
    `${comment.author} wrote about ${comment.path ? `\`${comment.path}\`${comment.line ? ` line ${comment.line}` : ''}` : 'the request'}:\n\n> ${comment.body.split('\n').join('\n> ')}`;
  if (comments.length === 1) {
    return `A reviewer left a comment on the ${word}. ${one(comments[0]!)}\n\nMake the change it asks for, and say in a sentence what you changed.`;
  }
  return `Reviewers left ${comments.length} comments on the ${word}.\n\n${comments.map((comment, index) => `${index + 1}. ${one(comment)}`).join('\n\n')}\n\nMake the changes they ask for, and say in a sentence for each what you changed.`;
}

/**
 * What the agent is told when the checks of its request failed: the jobs that failed, by name and
 * with their pages and the end of their logs, as the pipeline says. Without the pipeline only that
 * the checks failed.
 */
export function fixChecksPrompt(failed: FailedJob[], word: string, host: string) {
  const ask =
    'Read their logs, find out why, fix it, commit and push. Say in a sentence what was wrong and what you changed.';
  if (failed.length === 0) {
    return `The checks of the ${word} failed on ${host}. Find out which failed and why, fix it, commit and push. Say in a sentence what was wrong and what you changed.`;
  }
  const one = (job: FailedJob) =>
    `- \`${job.name}\`${job.stage ? ` (${job.stage})` : ''}${job.url ? `: ${job.url}` : ''}`;
  const head =
    failed.length === 1
      ? `A job of the ${word}'s pipeline failed on ${host}:`
      : `${failed.length} jobs of the ${word}'s pipeline failed on ${host}:`;
  const logs = failed
    .filter((job) => job.log?.trim())
    .map((job) => {
      const log = job.log!.trimEnd();
      // A fence longer than any in the log, so nothing the job printed ends it.
      const longest = Math.max(2, ...(log.match(/`+/g) ?? []).map((run) => run.length));
      const fence = '`'.repeat(longest + 1);
      return `The end of the log of \`${job.name}\`, as the job printed it:\n\n${fence}\n${log}\n${fence}`;
    });
  return [head, failed.map(one).join('\n'), ...logs, ask].join('\n\n');
}

/** A job that failed, as the agent is told of it. `log`: the end of what it printed, where that could be read. */
export type FailedJob = { name: string; stage: string; url: string; log?: string };

/** The jobs of a request's pipeline that wait for a person, as its line of checks tells of them. */
export type Waiting = {
  count: number;
  /** "6 manual jobs wait", "2 jobs wait for approval of production", "1 job waits for Platform to approve release". */
  words: string;
  /** The other jobs, briefly: "41 passed", "1 failed, 41 passed". Empty when there are none. */
  rest: string;
  /** What a press here does: start them (GitLab), approve them (GitHub, where the user is a reviewer). `null`: only others may. */
  act: 'start' | 'approve' | null;
  /** The words of that press: "Start all 6", "Approve and deploy". */
  label: string;
  /** What the press does, in a sentence for its title. */
  hint: string;
  /** Where it is done when it cannot be done here: the run on GitHub. */
  url: string | null;
  /** Whether a waiting job holds the merge back. A manual job that may fail does not. */
  holds: boolean;
};

/**
 * What waits for a person in a pipeline, or `null` when nothing does. On GitLab a manual job waits
 * to be started, and anyone who may run the pipeline starts it. On GitHub a job waits for the
 * reviewers of an environment to approve it; whether the user is one of them is GitHub's to say.
 */
export function waitingOf(info: CiInfo | null): Waiting | null {
  const runs = info?.pipeline?.runs ?? [];
  const jobs = runs.flatMap((run) => run.jobs);
  const waiting = jobs.filter((job) => job.state === 'manual');
  const count = waiting.length;
  if (!info || count === 0) return null;
  const jobsWait = (end: string) => `${count} ${count === 1 ? `job waits${end}` : `jobs wait${end}`}`;
  const rest = summary(
    jobs.filter((job) => job.state !== 'manual'),
    info.host,
  ).replace(/^no jobs$/, '');
  const holds = waiting.some((job) => !job.allowedToFail);
  if (info.host !== 'GitHub') {
    return {
      count,
      words: `${count} manual ${count === 1 ? 'job waits' : 'jobs wait'}`,
      rest,
      act: 'start',
      label: count === 1 ? 'Start it' : `Start all ${count}`,
      hint: `Starts ${count === 1 ? 'the manual job' : `the ${count} manual jobs`} on ${info.host}. One may deploy, so it takes a second press.`,
      url: null,
      holds,
    };
  }
  const reviews = runs.flatMap((run) => run.reviews ?? []);
  const places = [...new Set(reviews.map((review) => review.environment))];
  const mine = reviews.filter((review) => review.canApprove).map((review) => review.environment);
  if (mine.length > 0) {
    return {
      count,
      words: jobsWait(` for approval of ${listed(places)}`),
      rest,
      act: 'approve',
      // GitHub's own words for it: what an environment holds back is mostly a deployment.
      label: 'Approve and deploy',
      hint: `Approves ${listed([...new Set(mine)])} on GitHub in your name, so what waits for it runs. It takes a second press.`,
      url: null,
      holds,
    };
  }
  const others = [...new Set(reviews.flatMap((review) => review.reviewers))];
  return {
    count,
    words:
      others.length > 0 ? jobsWait(` for ${listed(others)} to approve ${listed(places)}`) : jobsWait(' for approval'),
    rest,
    act: null,
    label: '',
    hint: '',
    url: runs.find((run) => run.jobs.some((job) => job.state === 'manual'))?.url ?? null,
    holds,
  };
}

/**
 * What came of "Start all": what was started and what the host refused, with its words. The same
 * words of a refusal are said once for all it was said of.
 */
export function startedWords(done: Started, host: string): { tone: 'good' | 'bad'; words: string } {
  const parts: string[] = [];
  const count = done.started.length;
  if (count > 0) {
    parts.push(
      host === 'GitHub'
        ? `Approved ${listed(done.started)} on GitHub`
        : `Started ${count} ${count === 1 ? 'job' : 'jobs'} on ${host}`,
    );
  }
  const reasons = [...new Set(done.refused.map((one) => one.said))];
  for (const said of reasons) {
    const names = done.refused.filter((one) => one.said === said).map((one) => one.name);
    parts.push(`${host} refused ${listed(names)}: ${said.replace(/\.$/, '')}`);
  }
  return { tone: done.refused.length > 0 ? 'bad' : 'good', words: parts.join('; ') };
}
