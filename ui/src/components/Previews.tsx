import { createEffect, createSignal, Show, untrack, type Accessor, type JSX } from 'solid-js';
import { taskHref } from '../app/router';
import { core } from '../core/client';
import type { Detail } from '../core/details';
import { requests } from '../core/requests';
import type { Task, TaskIssue } from '../core/store';
import { createDetails, type Details, type Opened } from './DetailPanel';

/** An issue in a story: what is read of it, its key and where it lives. */
export type StoryIssue = Opened & { key: string; host: IssueHost };
/** A request in a story: what is read of it, and its number and address, which say what it is called. */
export type StoryRequest = Opened & { number: number; url: string };

/** What starts a task on an issue nobody works on, from the box at the head of its story. */
export type StoryStart = {
  press: () => void;
  disabled: () => boolean;
  /** True while the task is being started. */
  starting: () => boolean;
  /** Beside the button: the project the task starts in and the agent it starts with, as the row picks them. */
  pickers: () => JSX.Element;
  /** Starting a task moves the issue on in its tracker: Linear's to In progress. */
  moves?: boolean;
};

/**
 * One issue and its request, as one story told at the right of Home and Issues: what was asked,
 * what was done so far, and where its request stands. Read anew where it changes: a task started
 * from the panel, or a request opened since, is in the story at once.
 */
export type Story = {
  issue: StoryIssue | null;
  /** The task that works on it now. */
  taskId: () => string | null;
  /** Its request now: the task's own, or else one its issue has on another branch. */
  request: () => StoryRequest | null;
  /** Where the issue is from, for the line under its title: "Linear · APP", "shop". */
  from?: string;
  /** For an issue nobody works on: what starts a task on it. */
  start?: StoryStart;
  /** Lets the task go of the issue, to start the issue from scratch. */
  startOver?: () => void;
  /** What a request is called in the issue's project: "PR", "MR". */
  requestShort?: () => string;
  /** For a task that is finished: what came of it, said where its work and its request would be. */
  ended?: string;
};

/** Which of the two a story was opened on, and when: the panel goes to it each time it is asked. */
export type Part = { part: 'issue' | 'request'; at: number };

/**
 * The story at the right of Home and of Issues: one panel, opened from the button of an issue or of
 * a request on every card and row that has one. The issue's button opens the story on the issue,
 * the request's on the request; either, pressed while its own is in the story, closes it. Opening
 * another takes the place of the open one. Escape or "Close" closes it.
 */
export type Previews = {
  story: Accessor<Story | null>;
  on: Accessor<Part>;
  /** The issue of the story, as the tracker says it. */
  issue: Details;
  /** Its request, as the host says it. */
  request: Details;
  open: (story: Story, part: 'issue' | 'request') => void;
  close: () => void;
  /** True while the story is open. */
  any: () => boolean;
};

/** An issue picked in the search over everything, for the Issues screen to open at the right. `at`: when it was picked. */
export type WantedIssue = { projectId: string | null; key: string; source?: 'linear'; at: number };
const [wanted, setWanted] = createSignal<WantedIssue | null>(null);
export { wanted as wantedIssue, setWanted as setWantedIssue };

export function createPreviews(): Previews {
  const issue = createDetails();
  const request = createDetails();
  const [story, setStory] = createSignal<Story | null>(null);
  const [on, setOn] = createSignal<Part>({ part: 'issue', at: 0 });
  // The request of the story is read again whenever it is another one: a task's request opened since, or none.
  createEffect(() => {
    const now = story();
    const want = now ? now.request() : null;
    untrack(() => {
      if (!want) {
        if (request.opened()) request.close();
      } else if (request.opened()?.id !== want.id) request.open(want);
    });
  });
  return {
    story,
    on,
    issue,
    request,
    open: (what, part) => {
      if (what.issue) issue.open(what.issue);
      else issue.close();
      setOn({ part, at: Date.now() });
      setStory(what);
    },
    close: () => {
      setStory(null);
      issue.close();
      request.close();
    },
    any: () => story() !== null,
  };
}

const drawn = {
  width: '13',
  height: '13',
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.6',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const;

/** Where an issue lives, as the mark before its key: Linear's slashed ring, GitHub's dotted ring, GitLab's page, Sentry's triangle. */
export type IssueHost = 'github' | 'gitlab' | 'linear' | 'sentry';

export function HostMark(props: { host: IssueHost }): JSX.Element {
  return (
    <svg {...drawn} class={`host-mark host-${props.host}`}>
      {props.host === 'linear' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M4.2 11.8l7.6-7.6" />
        </>
      )}
      {props.host === 'github' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <circle cx="8" cy="8" r="1.2" fill="currentColor" />
        </>
      )}
      {props.host === 'gitlab' && <path d="M3.5 2.5h9v11h-9zM6 2.5v11" />}
      {props.host === 'sentry' && <path d="M8 2.5l6 10.5H2z" />}
    </svg>
  );
}

/** The mark of a merge or pull request: a branch that goes into another. */
export function RequestMark(): JSX.Element {
  return (
    <svg {...drawn} class="host-mark host-request">
      <circle cx="4" cy="3.5" r="1.5" />
      <circle cx="4" cy="12.5" r="1.5" />
      <circle cx="12" cy="12.5" r="1.5" />
      <path d="M4 5v6M12 11V6.5a2 2 0 0 0-2-2H7.5M9 3L7.5 4.5 9 6" />
    </svg>
  );
}

/**
 * A button that opens the story of an issue at the right, on the issue, and closes it again while
 * that issue is in it. It shows where the issue lives and its key; `long` says "Issue" before the
 * key where there is room.
 */
export function IssueButton(props: {
  previews: Previews;
  /** The name the issue is opened under: the button is pressed while that one is in the story. */
  id: string;
  story: () => Story;
  issueKey: string;
  host: IssueHost;
  long?: boolean;
  class?: string;
}): JSX.Element {
  const pressed = () => props.previews.issue.opened()?.id === props.id;
  return (
    <button
      type="button"
      class={`open-chip ${props.class ?? ''}`}
      aria-pressed={pressed()}
      aria-label={`Open issue ${props.issueKey} at the right`}
      title={pressed() ? `Close issue ${props.issueKey}` : `Read issue ${props.issueKey} at the right of the screen`}
      onClick={() => (pressed() ? props.previews.close() : props.previews.open(props.story(), 'issue'))}
    >
      <HostMark host={props.host} />
      <Show when={props.long}>
        <span class="open-chip-word">Issue</span>
      </Show>
      <span class="open-chip-key">{props.issueKey}</span>
    </button>
  );
}

/** How a request is called: "MR !48" and "merge request !48" on GitLab, "PR #128" and "pull request #128" on GitHub. */
export function requestWords(request: { number: number; url: string }): { short: string; long: string } {
  const gitlab = request.url.includes('/merge_requests/');
  const number = `${gitlab ? '!' : '#'}${request.number}`;
  return gitlab
    ? { short: `MR ${number}`, long: `merge request ${number}` }
    : { short: `PR ${number}`, long: `pull request ${number}` };
}

/** A button that opens the story of a merge request at the right, on the request, and closes it again while that request is in it. */
export function RequestButton(props: {
  previews: Previews;
  id: string;
  story: () => Story;
  request: { number: number; url: string };
  class?: string;
}): JSX.Element {
  const pressed = () => props.previews.request.opened()?.id === props.id;
  const words = () => requestWords(props.request);
  return (
    <button
      type="button"
      class={`open-chip ${props.class ?? ''}`}
      aria-pressed={pressed()}
      aria-label={`Open ${words().long} at the right`}
      title={pressed() ? `Close ${words().long}` : `Read ${words().long} at the right of the screen`}
      onClick={() => (pressed() ? props.previews.close() : props.previews.open(props.story(), 'request'))}
    >
      <RequestMark />
      <span class="open-chip-key">{words().short}</span>
    </button>
  );
}

/** The name an issue is opened under: the same on Home, on Issues and in a task, so what was read anywhere is shown at once. */
export function issueOpenedId(projectId: string, issue: Pick<TaskIssue, 'key' | 'source'>): string {
  return `issue:${issue.source === 'linear' ? 'linear' : projectId}:${issue.key}`;
}

/** An issue of a project, to read in a story. With `taskId`, its foot leads to the task that works on it. */
export function projectIssue(projectId: string, issue: TaskIssue, taskId?: string): StoryIssue {
  const source = issue.source === 'linear' ? 'linear' : undefined;
  return {
    id: issueOpenedId(projectId, issue),
    title: issue.title,
    projectId,
    key: issue.key,
    host: issue.source,
    ask: () => core.request<Detail>('issues.detail', { projectId, key: issue.key, source }),
    foot: taskId
      ? () => (
          <a class="btn" href={taskHref(taskId)} title="Open its task: the agent, the code, the changes">
            Open task
          </a>
        )
      : undefined,
  };
}

/** The issue a task works on, to read in a story. */
export function taskIssue(task: Task, issue: TaskIssue): StoryIssue {
  return projectIssue(task.info.projectId, issue, task.info.id);
}

/** The name a task's request is opened under. */
export const requestOpenedId = (taskId: string) => `request:${taskId}`;

/** The merge request of a task, to read in a story: what stands before its merge, its comments, changes and checks. */
export function taskRequest(task: Task, request: { number: number; url: string; title?: string }): StoryRequest {
  const taskId = task.info.id;
  return {
    id: requestOpenedId(taskId),
    title: request.title ?? task.info.title,
    projectId: task.info.projectId,
    taskId,
    number: request.number,
    url: request.url,
    ask: () => core.request<Detail>('mr.detail', { taskId }),
  };
}

/** The story of a task: its issue, when it has one, and its request, when it has one. */
export function taskStory(task: Task): Story {
  const taskId = task.info.id;
  return {
    issue: task.info.issue ? taskIssue(task, task.info.issue) : null,
    taskId: () => taskId,
    request: () => {
      const known = requests[taskId]?.request;
      return known ? taskRequest(task, known) : null;
    },
  };
}

/** The buttons of a task's issue and request, side by side, for each of them that it has. Both open the task's story. */
export function TaskPreviewButtons(props: { previews: Previews; task: Task; long?: boolean }): JSX.Element {
  const request = () => requests[props.task.info.id]?.request;
  return (
    <>
      <Show when={props.task.info.issue}>
        {(issue) => (
          <IssueButton
            previews={props.previews}
            id={issueOpenedId(props.task.info.projectId, issue())}
            story={() => taskStory(props.task)}
            issueKey={issue().key}
            host={issue().source}
            long={props.long}
          />
        )}
      </Show>
      <Show when={request()}>
        {(known) => (
          <RequestButton
            previews={props.previews}
            id={requestOpenedId(props.task.info.id)}
            story={() => taskStory(props.task)}
            request={known()}
          />
        )}
      </Show>
    </>
  );
}
