import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from 'solid-js';
import { taskHref } from '../app/router';
import { ago } from '../components/bits';
import {
  blockedWhy,
  branchesOf,
  branchLine,
  branchMatches,
  openRequestsOf,
  plural,
  requestLine,
  requestMatches,
  type Branch,
  type Branches,
  type OpenRequest,
  type OpenRequests,
} from '../core/startFrom';
import { state } from '../core/store';

/** A list longer than this gets a box to find a row in. */
const FIND_FROM = 7;
/** At most this many rows are shown at once; the others are found by name. */
const SHOWN = 100;

/** The title of an open task, for saying which one works on a branch. */
export const titleOf = (taskId: string) => state.tasks[taskId]?.info.title ?? 'Another task';

/**
 * The open requests or the branches of a project, for a new task to start from: one is picked by
 * its button. What the task will do with it is said under the list, and what stands in its way:
 * a branch an open task works on is not opened a second time, that task is offered instead.
 */
export function StartFromPicker(props: {
  kind: 'request' | 'branch';
  projectId: string;
  racing: boolean;
  request: OpenRequest | null;
  branch: Branch | null;
  onRequest: (request: OpenRequest | null) => void;
  onBranch: (branch: Branch | null) => void;
}): JSX.Element {
  const [requests, setRequests] = createSignal<OpenRequests | null>(null);
  const [branches, setBranches] = createSignal<Branches | null>(null);
  const [reading, setReading] = createSignal(false);
  const [failed, setFailed] = createSignal<string | null>(null);
  const [query, setQuery] = createSignal('');

  /** Asks the core again. What was picked stays picked, as it stands now, while it is still there. */
  const read = async () => {
    const [kind, projectId] = [props.kind, props.projectId];
    setReading(true);
    setFailed(null);
    try {
      if (kind === 'request') {
        const found = await openRequestsOf(projectId);
        if (props.kind !== kind || props.projectId !== projectId) return;
        setRequests(found);
        const picked = props.request && found.requests.find((one) => one.number === props.request!.number);
        props.onRequest(picked ?? null);
      } else {
        const found = await branchesOf(projectId);
        if (props.kind !== kind || props.projectId !== projectId) return;
        setBranches(found);
        const picked = props.branch && found.branches.find((one) => one.name === props.branch!.name);
        props.onBranch(picked ?? null);
      }
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error));
    } finally {
      setReading(false);
    }
  };
  createEffect(
    on([() => props.kind, () => props.projectId], ([, projectId]) => {
      setQuery('');
      setRequests(null);
      setBranches(null);
      if (projectId) void read();
    }),
  );

  const host = () => requests()?.host ?? null;
  const word = () => host()?.word ?? 'merge request';
  const listed = createMemo(() =>
    props.kind === 'request'
      ? (requests()?.requests ?? []).filter((one) => requestMatches(one, query()))
      : (branches()?.branches ?? []).filter((one) => branchMatches(one, query())),
  );
  const total = () =>
    props.kind === 'request' ? (requests()?.requests.length ?? 0) : (branches()?.branches.length ?? 0);
  const listName = () => (props.kind === 'request' ? `Open ${plural(word())}` : 'Branches');
  const blocked = () =>
    blockedWhy({ request: props.request, branch: props.branch }, props.racing, branches()?.folder ?? null, titleOf);
  const takenBy = () => (props.racing ? null : (props.request?.taskId ?? props.branch?.taskId ?? null));

  /** What becomes of the picked one, when nothing stands in the way. */
  const what = () => {
    const request = props.kind === 'request' ? props.request : null;
    const branch = props.kind === 'branch' ? props.branch : null;
    const name = request?.branch ?? branch?.name;
    if (!name) return null;
    if (props.racing) {
      return `Each agent starts from ${name} in a copy of the code of its own, on a branch of its own. The result you keep is compared with ${name}.`;
    }
    if (request) {
      return `The task works on ${name}, the branch of ${request.name}, in a copy of the code of its own: what it pushes goes into ${request.name}. With nothing written above, the agent goes on with ${request.name}, from its title and description.`;
    }
    const remoteOnly = branch && !branch.local ? ` It is made here from ${branches()?.remote ?? 'the remote'}'s.` : '';
    return `The task works on ${name} in a copy of the code of its own.${remoteOnly} If ${name} has an open request, the task goes on with it. With nothing written above, the agent goes on from its last commit.`;
  };

  return (
    <section
      class="start-from"
      aria-label={props.kind === 'request' ? 'Merge requests to start from' : 'Branches to start from'}
    >
      <div class="start-from-head">
        <span class="start-from-says">
          <Show
            when={props.kind === 'request'}
            fallback={
              <>
                Branches of the project
                <Show when={branches()?.remote}>{(remote) => `, here and on ${remote()}`}</Show>, the latest committed
                to first.
              </>
            }
          >
            Open {plural(word())}
            <Show when={host()}>{(known) => ` of ${known().name} ${known().slug}`}</Show>, the latest changed first.
          </Show>
        </span>
        <Show when={total() >= FIND_FROM}>
          <input
            class="field start-from-find"
            type="search"
            aria-label={props.kind === 'request' ? `Find a ${word()}` : 'Find a branch'}
            placeholder={props.kind === 'request' ? 'Number, title, author or branch' : 'Name, commit or author'}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        </Show>
        <button type="button" class="btn tiny ghost" disabled={reading()} onClick={() => void read()}>
          {reading() ? 'Reading' : 'Read again'}
        </button>
      </div>

      <Show when={failed() ?? requests()?.problem}>
        {(said) => (
          <p class="form-error" role="alert">
            {said()}
          </p>
        )}
      </Show>
      <Show when={props.kind === 'branch' && branches()?.problem}>
        {(said) => <p class="start-from-note">{said()}</p>}
      </Show>
      <Show when={props.kind === 'request' && requests() && !host()}>
        <p class="start-from-note">
          This project's remote is not on GitHub, GitLab or Bitbucket, so it has no requests to start from. Start from a
          branch instead.
        </p>
      </Show>
      <Show when={props.kind === 'branch' && branches()?.git === false}>
        <p class="start-from-note">
          This project's folder is not a git repository with commits: it has no branches, and a task there works in the
          folder itself.
        </p>
      </Show>
      <Show when={reading() && total() === 0}>
        <p class="start-from-note" role="status">
          {props.kind === 'request' ? 'Reading the open requests…' : 'Fetching and reading the branches…'}
        </p>
      </Show>
      <Show
        when={
          !reading() &&
          total() === 0 &&
          ((props.kind === 'request' && host() && !requests()?.problem) || (props.kind === 'branch' && branches()?.git))
        }
      >
        <p class="start-from-note">
          {props.kind === 'request'
            ? `No ${plural(word())} are open in ${host()?.slug}.`
            : 'This project has no branches yet.'}
        </p>
      </Show>
      <Show when={total() > 0 && listed().length === 0}>
        <p class="start-from-note">Nothing matches “{query()}”.</p>
      </Show>

      <Show when={listed().length > 0}>
        <ul class={`start-from-list of-${props.kind}`} aria-label={listName()}>
          <Show
            when={props.kind === 'request'}
            fallback={
              <For each={(listed() as Branch[]).slice(0, SHOWN)}>
                {(branch) => (
                  <li>
                    <button
                      type="button"
                      class="start-from-row"
                      aria-pressed={props.branch?.name === branch.name}
                      onClick={() => props.onBranch(props.branch?.name === branch.name ? null : branch)}
                    >
                      <span class="start-from-key mono" title={branch.name}>
                        {branch.name}
                      </span>
                      <span class="start-from-title">{branch.subject}</span>
                      <span class="start-from-tags">
                        <Show when={branch.taskId}>
                          <span class="tag">Has a task</span>
                        </Show>
                        <Show when={branch.openIn}>
                          <span class="tag">
                            {branch.openIn === branches()?.folder ? "Open in the project's folder" : 'Open in a folder'}
                          </span>
                        </Show>
                      </span>
                      <span class="start-from-line">{branchLine(branch, branches()?.remote ?? null, ago)}</span>
                    </button>
                  </li>
                )}
              </For>
            }
          >
            <For each={(listed() as OpenRequest[]).slice(0, SHOWN)}>
              {(request) => (
                <li>
                  <button
                    type="button"
                    class="start-from-row"
                    aria-pressed={props.request?.number === request.number}
                    disabled={!request.own}
                    title={
                      request.own ? undefined : `${request.name} comes from a fork: its branch is in another repository`
                    }
                    onClick={() => props.onRequest(props.request?.number === request.number ? null : request)}
                  >
                    <span class="start-from-key mono">{request.name}</span>
                    <span class="start-from-title">{request.title}</span>
                    <span class="start-from-tags">
                      <Show when={request.draft}>
                        <span class="tag">Draft</span>
                      </Show>
                      <Show when={request.taskId}>
                        <span class="tag">Has a task</span>
                      </Show>
                      <Show when={!request.own}>
                        <span class="tag">From a fork</span>
                      </Show>
                    </span>
                    <span class="start-from-line">{requestLine(request, ago)}</span>
                  </button>
                </li>
              )}
            </For>
          </Show>
        </ul>
        <Show when={listed().length > SHOWN}>
          <p class="start-from-note">
            The {SHOWN} latest of {listed().length} are shown. Find the others by name.
          </p>
        </Show>
      </Show>

      <Show
        when={blocked()}
        fallback={
          <Show when={what()}>
            <p class="start-from-picked" role="status">
              {what()}
            </p>
          </Show>
        }
      >
        <p class="start-from-picked blocked" role="status">
          <span class="grow">{blocked()}</span>
          <Show when={takenBy()}>
            {(taskId) => (
              <a class="btn small" href={taskHref(taskId())}>
                Open that task
              </a>
            )}
          </Show>
        </p>
      </Show>
    </section>
  );
}
