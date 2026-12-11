import { createEffect, createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import { countWords, looked, wordsOf, type IssueSort } from '../core/issueList';
import { createKept } from '../core/kept';
import { stageOfTask } from '../core/requests';
import { stageWord } from '../core/stages';
import { addStartedTask, agentOf, projectName, state, type TaskInfo } from '../core/store';
import { ago, Chip, StageGlyph } from './bits';

/** An organization of Sentry a token sees. */
type Org = { slug: string; name: string };

/** What of Sentry is connected. No token is ever sent back: only that there is one. */
type Status = {
  connected: boolean;
  url: string;
  org: string;
  projects: Record<string, string>;
  /** Connected by a sign-in through the browser, and not by a pasted token. */
  signedIn: boolean;
  /** Whether a sign-in through the browser can be offered: the editor is registered at Sentry. */
  canSignIn: boolean;
  /** A sign-in that waits to be approved in Sentry: the code it shows there, and its page. */
  pending: { code: string; open: string; until: number } | null;
  /** The organizations to pick from, when the token that was tried sees several. */
  orgs?: Org[];
};

/** An unresolved issue of Sentry as the core lists it. */
export type SentryIssue = {
  /** Sentry's number for it. */
  id: string;
  /** Its short name, such as SHOP-1A. */
  key: string;
  title: string;
  culprit: string;
  level: string;
  count: number;
  users: number;
  firstSeen: number;
  lastSeen: number;
  url: string;
  taskId: string | null;
};

type Listed = { slug: string | null; issues: SentryIssue[] };

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** "1,204 times, 87 users": how often an error happens and to how many. */
export function sentryNumbers(issue: Pick<SentryIssue, 'count' | 'users'>): string {
  const times = `${issue.count.toLocaleString('en-US')} ${issue.count === 1 ? 'time' : 'times'}`;
  if (issue.users === 0) return times;
  return `${times}, ${issue.users.toLocaleString('en-US')} ${issue.users === 1 ? 'user' : 'users'}`;
}

/** Where Sentry's own is: the address a token is made at when the user named no other. */
const SENTRY_IO = 'https://sentry.io';

/**
 * What the Issues screen knows of Sentry: whether it is connected, and the unresolved errors of
 * the projects that are joined to one of Sentry's. The card that connects it stands at the head of
 * the screen and the errors are a list of their own further down, so both read from here.
 */
export function createSentry() {
  const [status, setStatus] = createKept<Status | null>('sentry.status', null);
  const [listed, setListed] = createKept<Record<string, Listed>>('sentry.issues', {});
  const [problems, setProblems] = createSignal<Record<string, string>>({});
  /** What went wrong with connecting, said at the card, and with an error's row, said over the lists. */
  const [problem, setProblem] = createSignal<string | null>(null);
  const [listProblem, setListProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);

  const loadIssues = async (now: Status) => {
    for (const projectId of Object.keys(now.projects)) {
      try {
        const found = await core.request<Listed>('sentry.issues', { projectId });
        setListed((before) => ({ ...before, [projectId]: found }));
        setProblems((before) => Object.fromEntries(Object.entries(before).filter(([id]) => id !== projectId)));
      } catch (error) {
        setProblems((before) => ({ ...before, [projectId]: said(error) }));
      }
    }
  };

  // One reading at a time; one asked for meanwhile follows it.
  let reading = false;
  let again = false;
  const load = async () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      const now = await core.request<Status>('sentry.status');
      setStatus(now);
      if (now.connected) await loadIssues(now);
    } catch (error) {
      setProblem(said(error));
    } finally {
      reading = false;
      if (again) {
        again = false;
        void load();
      }
    }
  };

  onMount(() => {
    void load();
    const stop = core.onEvent((event) => {
      // A sign-in that was refused in Sentry, or whose code ran out, says so once.
      if (event.event === 'sentry.signin') {
        const told = (event.data as { problem?: unknown } | null)?.problem;
        if (typeof told === 'string') setProblem(told);
      }
      if (
        ['integrations.changed', 'task.created', 'task.archived', 'projects.changed', 'link.open'].includes(event.event)
      )
        void load();
    });
    onCleanup(stop);
  });

  /** Does one thing at a time. What goes wrong is said where the thing was asked for. */
  const act = async (name: string, work: () => Promise<unknown>, where: 'card' | 'list' = 'card') => {
    if (busy()) return;
    const say = where === 'card' ? setProblem : setListProblem;
    setBusy(name);
    say(null);
    try {
      await work();
    } catch (error) {
      say(said(error));
    } finally {
      setBusy(null);
    }
  };

  /** How many unresolved errors the joined projects have between them. */
  const count = () =>
    Object.keys(status()?.projects ?? {}).reduce((sum, id) => sum + (listed()[id]?.issues.length ?? 0), 0);

  return {
    status,
    setStatus,
    listed,
    setListed,
    problems,
    problem,
    setProblem,
    listProblem,
    setListProblem,
    busy,
    act,
    count,
  };
}

export type Sentry = ReturnType<typeof createSentry>;

/**
 * The card of Sentry at the head of the Issues screen. Not connected, it says what Sentry is for
 * here and how to connect it, step by step; connected, it says to which organization.
 */
export function SentryConnect(props: {
  sentry: Sentry;
  /** Puts the errors of Sentry on show: asked for once it is connected, and from the card. */
  onShow: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the screen makes one of these and never another
  const { status, setStatus, problem, setProblem, busy, act } = props.sentry;
  const [token, setToken] = createSignal('');
  const [org, setOrg] = createSignal('');
  const [url, setUrl] = createSignal('');
  /** The organizations the pasted token sees, when it sees several, and the one picked among them. */
  const [orgs, setOrgs] = createSignal<Org[] | null>(null);
  const [picked, setPicked] = createSignal('');

  /** Where a token is made: at the user's own Sentry when they named one, else at Sentry's. */
  const tokensAt = () => {
    const own = url().trim().replace(/\/+$/, '');
    return `${/^https?:\/\/[^/\s]+$/.test(own) ? own : SENTRY_IO}/settings/account/api/auth-tokens/`;
  };

  const connect = (orgNow: string) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('connect', async () => {
      const now = await core.request<Status>('sentry.connect', {
        token: token().trim(),
        org: orgNow,
        url: url().trim(),
      });
      setStatus(now);
      // A token that sees several organizations is not kept until one of them is picked.
      if (now.orgs && now.orgs.length > 0) {
        setOrgs(now.orgs);
        setPicked(now.orgs[0]!.slug);
        return;
      }
      setOrgs(null);
      setToken('');
      if (now.connected) props.onShow();
    });

  const signIn = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('signin', async () => {
      const now = await core.request<Status>('sentry.signin', { url: url().trim() });
      setStatus(now);
      if (!now.pending) return;
      signingIn = true;
      window.open(now.pending.open, '_blank', 'noopener');
    });
  /** A sign-in begun from this card: once it connects, the errors are put on show, as after a token. */
  let signingIn = false;
  createEffect(() => {
    if (!signingIn || status()?.connected !== true) return;
    signingIn = false;
    props.onShow();
  });

  const forget = () =>
    act('connect', async () => {
      setOrgs(null);
      setStatus(await core.request<Status>('sentry.connect', { token: '' }));
    });

  return (
    <Show when={status()}>
      {(now) => (
        <>
          <Show when={problem()}>
            <p class="banner danger flush" role="alert">
              <span class="grow">{problem()}</span>
              <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
                Dismiss
              </button>
            </p>
          </Show>
          <Show
            when={!now().connected}
            fallback={
              <section class="issues-connect" aria-label="Sentry">
                <span class="grow soft">
                  Connected to Sentry, organization {now().org}
                  {now().url === SENTRY_IO ? '' : ` at ${now().url}`}.{' '}
                  {now().signedIn ? 'You signed in through your browser.' : 'The token is kept on this computer.'}{' '}
                  Errors are only read: Sentry resolves one itself when a commit that says “Fixes” with its name reaches
                  it.
                </span>
                <Show when={Object.keys(now().projects).length === 0 && state.projects.length > 0}>
                  <button type="button" class="btn small" onClick={() => props.onShow()}>
                    Pick the Sentry projects
                  </button>
                </Show>
                <button type="button" class="btn small ghost" disabled={busy() !== null} onClick={() => void forget()}>
                  {now().signedIn ? 'Sign out of Sentry' : 'Forget the token'}
                </button>
              </section>
            }
          >
            <section class="issues-connect connect-how" aria-label="Sentry">
              <div class="issues-linear-how">
                <strong>Connect Sentry</strong> to see the errors of your running app here and start a task from one,
                with its stack trace. <span class="soft">Sentry is only read.</span>
              </div>
              <Show
                when={now().pending}
                fallback={
                  <>
                    <Show when={now().canSignIn}>
                      <div class="connect-row">
                        <button
                          type="button"
                          class="btn small primary"
                          disabled={busy() !== null}
                          onClick={() => void signIn()}
                        >
                          {busy() === 'signin' ? 'Asking Sentry' : 'Sign in with Sentry'}
                        </button>
                        <span class="soft">Sentry opens in your browser. Approve there, and it is connected.</span>
                      </div>
                      <div class="soft">Or with a token:</div>
                    </Show>
                    {/* Without the list's own numbers Safari stops calling it a list, unless it is said to be one. */}
                    <ol class="connect-steps" role="list">
                      <li>
                        <div class="connect-row">
                          <a class="btn small" href={tokensAt()} target="_blank" rel="noreferrer">
                            Open Sentry
                          </a>
                          <span>
                            and press “Create New Token”. Give it <strong>Read</strong> for <strong>Project</strong>,{' '}
                            <strong>Issue &amp; Event</strong> and <strong>Organization</strong>; the rest can stay at
                            No Access.
                          </span>
                        </div>
                      </li>
                      <li>
                        <div class="connect-row">
                          <label for="sentry-token">Paste the token here</label>
                          <input
                            id="sentry-token"
                            class="field"
                            type="password"
                            autocomplete="off"
                            placeholder="sntryu_…"
                            value={token()}
                            onInput={(event) => {
                              setToken(event.currentTarget.value);
                              setOrgs(null);
                            }}
                            onKeyDown={(event) =>
                              event.key === 'Enter' && token().trim() !== '' && void connect(org().trim())
                            }
                          />
                          <button
                            type="button"
                            class="btn small"
                            disabled={busy() !== null || token().trim() === ''}
                            onClick={() => void connect(org().trim())}
                          >
                            {busy() === 'connect' ? 'Asking Sentry' : 'Connect Sentry'}
                          </button>
                          <span class="soft">Your organization is found by it. The token stays on this computer.</span>
                        </div>
                      </li>
                    </ol>
                    <Show when={orgs()}>
                      {(seen) => (
                        <div class="connect-row" role="group" aria-label="Which organization of Sentry">
                          <label for="sentry-pick">The token sees {seen().length} organizations. Which one?</label>
                          <select
                            id="sentry-pick"
                            class="issue-place"
                            value={picked()}
                            onChange={(event) => setPicked(event.currentTarget.value)}
                          >
                            <For each={seen()}>
                              {(one) => (
                                <option value={one.slug}>
                                  {one.name || one.slug} ({one.slug})
                                </option>
                              )}
                            </For>
                          </select>
                          <button
                            type="button"
                            class="btn small"
                            disabled={busy() !== null}
                            onClick={() => void connect(picked())}
                          >
                            Connect to it
                          </button>
                        </div>
                      )}
                    </Show>
                    <details class="connect-more">
                      <summary>A Sentry of your own, or a certain organization</summary>
                      <div class="connect-row">
                        <label for="sentry-url">Address of your own Sentry</label>
                        <input
                          id="sentry-url"
                          class="field"
                          placeholder="https://sentry.your-company.com"
                          autocomplete="off"
                          value={url()}
                          onInput={(event) => setUrl(event.currentTarget.value)}
                        />
                        <span class="soft">Leave it empty for sentry.io.</span>
                      </div>
                      <div class="connect-row">
                        <label for="sentry-org">Sentry organization</label>
                        <input
                          id="sentry-org"
                          class="field"
                          placeholder="acme, or https://acme.sentry.io"
                          autocomplete="off"
                          value={org()}
                          onInput={(event) => setOrg(event.currentTarget.value)}
                        />
                        <span class="soft">Its name, or the address of any page of it. Empty: the token finds it.</span>
                      </div>
                    </details>
                  </>
                }
              >
                {(pending) => (
                  <div class="connect-row" role="status">
                    <span class="grow">
                      Sentry is open in your browser and shows the code <strong class="mono">{pending().code}</strong>.
                      If it is the same there, pick your organization and approve.{' '}
                      <span class="soft">This connects by itself then.</span>
                    </span>
                    <a class="btn small" href={pending().open} target="_blank" rel="noreferrer">
                      Open Sentry again
                    </a>
                    <button
                      type="button"
                      class="btn small ghost"
                      onClick={() =>
                        void act('signin', async () => setStatus(await core.request<Status>('sentry.signin.cancel')))
                      }
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </Show>
            </section>
          </Show>
        </>
      )}
    </Show>
  );
}

/**
 * The errors of Sentry on the Issues screen: each project is joined to one of Sentry's, and the
 * unresolved errors of the joined ones are listed, the most frequent first. "Start" makes a task
 * whose first message is the error with its stack trace.
 */
export function SentryIssues(props: {
  sentry: Sentry;
  /** The agent a task starts with, as picked at the head of the screen. */
  agentId: string;
  /** What was picked for the task ahead of its agent: its model and the rest the agent offers. */
  options?: Record<string, string>;
  /** Only the errors nobody works on yet. */
  onlyFree: boolean;
  /** What is typed into the search of the screen: only the errors that hold it are listed. */
  query: string;
  /** The order picked for the lists of the screen. Sentry's own is the most frequent first. */
  sort: IssueSort;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the screen makes one of these and never another
  const { status, setStatus, listed, setListed, problems, listProblem, setListProblem, busy } = props.sentry;
  const act = (name: string, work: () => Promise<unknown>) => props.sentry.act(name, work, 'list');
  const setProblem = setListProblem;
  /** The projects of the organization, read when one is about to be picked. */
  const [theirs, setTheirs] = createSignal<{ slug: string; name: string }[] | null>(null);
  /** The project of the editor that is being joined, and what is picked for it. */
  const [joining, setJoining] = createSignal<string | null>(null);
  const [picked, setPicked] = createSignal('');

  const openJoin = (projectId: string) => {
    setPicked(status()?.projects[projectId] ?? '');
    setJoining(projectId);
    if (!theirs()) {
      core
        .request<{ projects: { slug: string; name: string }[] }>('sentry.projects')
        .then((found) => setTheirs(found.projects))
        .catch((error) => setProblem(said(error)));
    }
  };

  const join = (projectId: string) => {
    const slug = picked();
    return act(`join:${projectId}`, async () => {
      setStatus(await core.request<Status>('sentry.join', { projectId, slug }));
      if (!slug) setListed((before) => Object.fromEntries(Object.entries(before).filter(([id]) => id !== projectId)));
      setJoining(null);
    });
  };

  const start = (projectId: string, issue: SentryIssue) => {
    const [agentId, options] = [props.agentId, props.options ?? {}];
    return act(`start:${issue.id}`, async () => {
      const info = await core.request<TaskInfo>('sentry.start', { projectId, issueId: issue.id, agentId, options });
      await addStartedTask(info);
      go(taskHref(info.id));
    });
  };

  const shown = (projectId: string) => {
    const all = listed()[projectId]?.issues ?? [];
    // An error is found by its key, its name, its level and where it happens; it changed when it was last seen.
    return looked(props.onlyFree ? all.filter((issue) => !issue.taskId) : all, props.query, props.sort, (issue) => ({
      key: issue.key,
      title: issue.title,
      state: issue.level,
      changedAt: issue.lastSeen,
      more: [issue.culprit],
    }));
  };

  return (
    <Show when={status()}>
      {(now) => (
        <>
          <Show when={listProblem()}>
            <p class="banner danger flush" role="alert">
              <span class="grow">{listProblem()}</span>
              <button type="button" class="btn tiny" onClick={() => setListProblem(null)}>
                Dismiss
              </button>
            </p>
          </Show>
          <Show when={now().connected}>
            <For each={state.projects}>
              {(project) => {
                const slug = () => now().projects[project.id];
                return (
                  <section class="stage" aria-label={`Errors of ${project.name} in Sentry`}>
                    <div class="stage-head">
                      <h2 class="stage-title">{projectName(project.id)}</h2>
                      <span class="stage-note">
                        {slug()
                          ? `Errors in Sentry · ${slug()} · ${countWords(shown(project.id).length, (listed()[project.id]?.issues ?? []).length, props.query, 'unresolved')}`
                          : 'Errors in Sentry: not joined to a project of Sentry yet'}
                      </span>
                      <span class="grow" />
                      <Show
                        when={joining() === project.id}
                        fallback={
                          <button type="button" class="btn tiny ghost" onClick={() => openJoin(project.id)}>
                            {slug() ? 'Change the Sentry project' : 'Pick its Sentry project'}
                          </button>
                        }
                      >
                        <select
                          class="issue-place"
                          aria-label={`Sentry project for ${project.name}`}
                          value={picked()}
                          onChange={(event) => setPicked(event.currentTarget.value)}
                        >
                          <option value="">None</option>
                          <For each={theirs() ?? (slug() ? [{ slug: slug()!, name: slug()! }] : [])}>
                            {(one) => (
                              <option value={one.slug}>
                                {one.name} ({one.slug})
                              </option>
                            )}
                          </For>
                        </select>
                        <button
                          type="button"
                          class="btn tiny"
                          disabled={busy() !== null}
                          onClick={() => void join(project.id)}
                        >
                          Save
                        </button>
                        <button type="button" class="btn tiny ghost" onClick={() => setJoining(null)}>
                          Cancel
                        </button>
                      </Show>
                    </div>
                    <Show when={problems()[project.id]}>
                      <p class="stage-row plain danger">{problems()[project.id]}</p>
                    </Show>
                    <Show when={slug() && !problems()[project.id] && shown(project.id).length === 0}>
                      <p class="stage-row plain">
                        {(listed()[project.id]?.issues ?? []).length === 0
                          ? 'No unresolved errors.'
                          : wordsOf(props.query).length > 0
                            ? `Nothing here matches “${props.query.trim()}”.`
                            : props.onlyFree
                              ? 'Every unresolved error has a task.'
                              : 'No unresolved errors.'}
                      </p>
                    </Show>
                    <For each={shown(project.id)}>
                      {(issue) => {
                        const task = () => (issue.taskId ? state.tasks[issue.taskId] : undefined);
                        return (
                          <div class="stage-row issue-row">
                            <a class="issue-key" href={issue.url || undefined} target="_blank" rel="noreferrer">
                              {issue.key}
                            </a>
                            <span class="name" title={issue.title}>
                              {issue.title}
                            </span>
                            <span class="tag">{issue.level}</span>
                            <span class="issue-state">
                              {sentryNumbers(issue)} · last {ago(issue.lastSeen)}
                            </span>
                            <Show
                              when={task()}
                              fallback={
                                <>
                                  <span class="where-stopped">No task yet</span>
                                  <button
                                    type="button"
                                    class="btn small"
                                    title="Start a task on it and open it in the editor: the agent, the code, the changes and the preview"
                                    disabled={busy() !== null || props.agentId === ''}
                                    aria-label={`Start a task for ${issue.key} in the editor`}
                                    onClick={() => void start(project.id, issue)}
                                  >
                                    {busy() === `start:${issue.id}` ? 'Starting' : 'Start in editor'}
                                  </button>
                                </>
                              }
                            >
                              {(held) => (
                                <>
                                  <span class="where-stopped issue-task">
                                    <Chip agentId={held().info.agentId} short={agentOf(held())?.short ?? '··'} flat />
                                    <StageGlyph stage={stageOfTask(held())} />
                                    {stageWord(stageOfTask(held()))}
                                  </span>
                                  <a
                                    class="btn small"
                                    href={taskHref(held().info.id)}
                                    title="Open its task in the editor: the agent, the code, the changes and the preview"
                                  >
                                    Open in editor
                                  </a>
                                </>
                              )}
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </section>
                );
              }}
            </For>
          </Show>
        </>
      )}
    </Show>
  );
}
