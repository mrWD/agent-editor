import { createSignal, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import type { Detail } from '../core/details';
import { requests } from '../core/requests';
import { sizeOf } from '../core/sizes';
import type { Task, TaskIssue } from '../core/store';
import { ownTracker, type OwnTracker } from '../core/trackers';
import { HostMark, RequestMark, type IssueHost } from './HostMark';
import { createDetails, DetailDock, IssuePanel, RequestPanel, type Details, type Opened } from './DetailPanel';

/**
 * The issue of a task and its merge request, read at the right of Home and of Issues: the
 * Details panel twice, side by side, the issue first and the request after it. Each opens and
 * closes by a button of its own on every card and row that has one; opening another issue takes
 * the place of the open one, and the same for a request. Escape or × closes one, and the other
 * stays.
 */
export type Previews = {
  issue: Details;
  request: Details;
  /** Opens it, or closes it when it is the one open already. */
  toggleIssue: (what: Opened) => void;
  toggleRequest: (what: Opened) => void;
  /** Opens it, and leaves it open when it is open already. */
  showIssue: (what: Opened) => void;
  showRequest: (what: Opened) => void;
  /** True while either is open. */
  any: () => boolean;
};

/** The least room left to the screen beside the previews. Where both do not leave it, only the newest stays open. */
export const LEAST_BESIDE_PREVIEWS = 400;

/** An issue picked in the search over everything, for the Issues screen to open at the right. `at`: when it was picked. */
export type WantedIssue = { projectId: string | null; key: string; source?: OwnTracker; at: number };
const [wanted, setWanted] = createSignal<WantedIssue | null>(null);
export { wanted as wantedIssue, setWanted as setWantedIssue };

export function createPreviews(): Previews {
  const issue = createDetails();
  const request = createDetails();
  let newest: 'issue' | 'request' = 'issue';
  const bothFit = () => window.innerWidth - sizeOf('issue') - sizeOf('request') >= LEAST_BESIDE_PREVIEWS;
  /** In a window too narrow for both, the one opened before the newest is closed. */
  const fit = () => {
    if (issue.opened() && request.opened() && !bothFit()) (newest === 'issue' ? request : issue).close();
  };
  const show = (mine: Details, name: 'issue' | 'request') => (what: Opened) => {
    mine.open(what);
    newest = name;
    fit();
  };
  const toggle = (mine: Details, name: 'issue' | 'request') => (what: Opened) => {
    if (mine.opened()?.id === what.id) mine.close();
    else show(mine, name)(what);
  };
  onMount(() => {
    window.addEventListener('resize', fit);
    onCleanup(() => window.removeEventListener('resize', fit));
  });
  return {
    issue,
    request,
    toggleIssue: toggle(issue, 'issue'),
    toggleRequest: toggle(request, 'request'),
    showIssue: show(issue, 'issue'),
    showRequest: show(request, 'request'),
    any: () => issue.opened() !== null || request.opened() !== null,
  };
}

export { HostMark, type IssueHost };

/**
 * A button that opens an issue at the right, and closes it again while it is open. It shows where
 * the issue lives and its key; `long` says "Issue" before the key where there is room.
 */
export function IssueButton(props: {
  previews: Previews;
  /** The name the issue is opened under: the button is pressed while that one is open. */
  id: string;
  open: () => Opened;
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
      onClick={() => props.previews.toggleIssue(props.open())}
    >
      <HostMark host={props.host} />
      <Show when={props.long}>
        <span class="open-chip-word">Issue</span>
      </Show>
      <span class="open-chip-key">{props.issueKey}</span>
    </button>
  );
}

/** How a request is called: "MR !48" and "merge request !48" on GitLab, "PR #128" and "pull request #128" on GitHub and Bitbucket. */
export function requestWords(request: { number: number; url: string }): { short: string; long: string } {
  const gitlab = request.url.includes('/merge_requests/');
  const number = `${gitlab ? '!' : '#'}${request.number}`;
  return gitlab
    ? { short: `MR ${number}`, long: `merge request ${number}` }
    : { short: `PR ${number}`, long: `pull request ${number}` };
}

/** A button that opens a merge request at the right, and closes it again while it is open. */
export function RequestButton(props: {
  previews: Previews;
  id: string;
  open: () => Opened;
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
      onClick={() => props.previews.toggleRequest(props.open())}
    >
      <RequestMark />
      <span class="open-chip-key">{words().short}</span>
    </button>
  );
}

/** The name an issue is opened under: the same on Home, on Issues and in a task, so what was read anywhere is shown at once. */
export function issueOpenedId(projectId: string, issue: Pick<TaskIssue, 'key' | 'source'>): string {
  return `issue:${ownTracker(issue.source) ?? projectId}:${issue.key}`;
}

/** An issue of a project, to open at the right. With `taskId`, its panel says how that task goes and leads to it. */
export function projectIssue(projectId: string, issue: TaskIssue, taskId?: string): Opened {
  const source = ownTracker(issue.source);
  return {
    id: issueOpenedId(projectId, issue),
    title: issue.title,
    projectId,
    ask: () => core.request<Detail>('issues.detail', { projectId, key: issue.key, source }),
    worksOnIt: taskId ? () => taskId : undefined,
  };
}

/** The issue a task works on, to open at the right. Its panel leads to the task. */
export function taskIssue(task: Task, issue: TaskIssue): Opened {
  return projectIssue(task.info.projectId, issue, task.info.id);
}

/** The name a task's request is opened under. */
export const requestOpenedId = (taskId: string) => `request:${taskId}`;

/** The merge request of a task, to open at the right: what stands before its merge, its comments, changes and checks. */
export function taskRequest(task: Task): Opened {
  const taskId = task.info.id;
  return {
    id: requestOpenedId(taskId),
    title: requests[taskId]?.request.title ?? task.info.title,
    projectId: task.info.projectId,
    taskId,
    ask: () => core.request<Detail>('mr.detail', { taskId }),
  };
}

/** The buttons of a task's issue and request, side by side, for each of them that it has. */
export function TaskPreviewButtons(props: { previews: Previews; task: Task; long?: boolean }): JSX.Element {
  const request = () => requests[props.task.info.id]?.request;
  return (
    <>
      <Show when={props.task.info.issue}>
        {(issue) => (
          <IssueButton
            previews={props.previews}
            id={issueOpenedId(props.task.info.projectId, issue())}
            open={() => taskIssue(props.task, issue())}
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
            open={() => taskRequest(props.task)}
            request={known()}
          />
        )}
      </Show>
    </>
  );
}

/** Where the previews stand: at the right of the screen, beside it, the issue first. */
export function PreviewDock(props: { previews: Previews }): JSX.Element {
  return (
    <DetailDock beside>
      <IssuePanel details={props.previews.issue} onRequest={(task) => props.previews.showRequest(taskRequest(task))} />
      <RequestPanel details={props.previews.request} />
    </DetailDock>
  );
}
