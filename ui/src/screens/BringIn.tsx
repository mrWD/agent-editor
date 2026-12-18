import { batch, createEffect, createMemo, createSignal, For, onMount, Show, untrack, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { ago, Chip } from '../components/bits';
import {
  changedLine,
  counted,
  either,
  footLine,
  fromHome,
  grouped,
  keyOf,
  matching,
  placeOf,
  SOURCE_NAMES,
  type Conversation,
  type Detail,
  type Listing,
  type Step,
} from '../core/imports';
import { addProject, bringIn, conversation, conversations, state } from '../core/store';

/** How many conversations of a project, and how many other folders, are listed before "Show more". */
const AT_FIRST = 4;
/** The marks of the agents conversations come from, for one the editor does not list as an agent. */
const MARKS: Record<string, string> = { claude: 'Cl', codex: 'Cx', gemini: 'Gm' };

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Whether a thing said begins a run of the same speaker's: its name is said there, once. */
const headsRun = (detail: Detail, index: number) =>
  index === 0 || detail.said[index - 1]?.who !== detail.said[index]?.who;
/** Where the last run of the same speaker's begins. */
const lastRun = (detail: Detail) => {
  let at = detail.said.length - 1;
  while (at > 0 && !headsRun(detail, at)) at -= 1;
  return at;
};
const markOf = (agent: string) => state.agents.find((one) => one.id === agent)?.short ?? MARKS[agent] ?? '?';
const agentName = (agent: string) => state.agents.find((one) => one.id === agent)?.name ?? SOURCE_NAMES[agent] ?? agent;

function FolderGlyph(): JSX.Element {
  return (
    <svg class="bring-folder" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M2 4.5h4l1.5 1.5H14v6.5H2z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linejoin="round"
      />
    </svg>
  );
}

/** What a step came to, in a few signs: the lines of a change, how a command ended. */
function StepResult(props: { step: Step }): JSX.Element {
  const step = () => props.step;
  return (
    <span class="bring-step-result">
      <Show when={step().added !== null || step().removed !== null}>
        <span class="add">+{step().added ?? 0}</span>
        <Show when={(step().removed ?? 0) > 0}>
          {' '}
          <span class="del">−{step().removed}</span>
        </Show>
      </Show>
      <Show when={step().passed !== null}>
        <span classList={{ add: step().passed === true, del: step().passed === false }}>
          {step().passed ? 'passed' : step().code !== null ? `exit ${step().code}` : 'stopped'}
        </span>
      </Show>
      <Show when={step().failed && step().passed === null}>
        <span class="del">failed</span>
      </Show>
    </span>
  );
}

/**
 * Brings a conversation an agent had on this computer into the editor as a task: Claude Code's,
 * Codex's and Gemini CLI's, whichever keep theirs here. On the left the conversations by the project
 * they worked in, and the folders of the others that are no project yet; on the right the one picked:
 * who had it, what it changed that is still not committed, and where it stopped. At the foot what
 * bringing it in does. One that is a task already is opened, not brought in twice.
 */
export function BringIn(props: { onClose: () => void }): JSX.Element {
  const [listing, setListing] = createSignal<Listing | null>(null);
  const [typed, setTyped] = createSignal('');
  const [opened, setOpened] = createSignal<Record<string, boolean>>({});
  const [picked, setPicked] = createSignal<string | null>(null);
  const [detail, setDetail] = createSignal<Detail | null>(null);
  const [all, setAll] = createSignal(false);
  const [reading, setReading] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  let find: HTMLInputElement | undefined;

  const load = async () => {
    try {
      setListing(await conversations());
    } catch (error) {
      setListing({ home: null, sources: [], conversations: [], others: [] });
      setProblem(said(error));
    }
  };
  onMount(() => {
    find?.focus();
    void load();
  });

  const home = () => listing()?.home ?? null;
  const names = () => {
    const found = (listing()?.sources ?? []).filter((one) => one.found > 0).map((one) => one.name);
    return found.length > 0 ? found : Object.values(SOURCE_NAMES);
  };
  const problems = () => (listing()?.sources ?? []).filter((one) => one.problem);
  const shown = createMemo(() => matching(listing()?.conversations ?? [], typed()));
  const groups = createMemo(() => grouped(shown(), state.projects));
  // The other folders are found by their path.
  const others = createMemo(() =>
    (listing()?.others ?? []).filter(
      (one) => matching([{ title: '', branch: null, cwd: one.folder }], typed()).length > 0,
    ),
  );
  const listed = (key: string, rows: Conversation[]) => (opened()[key] ? rows : rows.slice(0, AT_FIRST));
  const open = (key: string) => setOpened({ ...opened(), [key]: true });
  const order = createMemo(() => groups().flatMap((group) => listed(group.project.id, group.conversations)));
  const current = () => order().find((one) => keyOf(one) === picked()) ?? null;

  // The first conversation is picked at first, and again when what is typed leaves the one picked out.
  createEffect(() => {
    if (!current()) setPicked(order()[0] ? keyOf(order()[0]!) : null);
  });

  // The one picked is read whole. An answer for one that is no longer picked is not shown.
  let asked = 0;
  createEffect(() => {
    const one = current();
    const whole = all();
    const mine = ++asked;
    if (!one) {
      setDetail(null);
      return;
    }
    setReading(true);
    // What is shown of another conversation goes; the same one, read again whole, stays until it comes.
    untrack(() => detail() && keyOf(detail()!) !== keyOf(one) && setDetail(null));
    conversation(one.agent, one.id, whole)
      .then((read) => mine === asked && setDetail(read))
      .catch((error) => mine === asked && (setDetail(null), setProblem(said(error))))
      .finally(() => mine === asked && setReading(false));
  });
  const pick = (one: Conversation) => {
    if (keyOf(one) === picked()) return;
    batch(() => {
      setAll(false);
      setProblem(null);
      setPicked(keyOf(one));
    });
  };

  const projectOf = (one: { projectId: string | null }) =>
    state.projects.find((project) => project.id === one.projectId);

  const take = async () => {
    const one = detail();
    if (!one || busy()) return;
    if (one.taskId) {
      props.onClose();
      go(taskHref(one.taskId));
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const id = await bringIn(one.agent, one.id);
      props.onClose();
      go(taskHref(id));
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  const adopt = async (folder: string) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      await addProject(folder);
      await load();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  const rowMeta = (one: Conversation) => {
    if (one.taskId) return `Already the task “${one.taskTitle ?? ''}”`;
    const where = projectOf(one) ? placeOf(one, projectOf(one)!.path) : one.cwd;
    const parts = [ago(one.lastAt)];
    if (!one.folderThere) parts.push('its folder is gone, so it gets a copy of its own');
    else {
      if (one.branch) parts.push(one.branch);
      if (where !== "the project's folder") parts.push(where);
    }
    return parts.join(' · ');
  };

  return (
    <>
      <div class="scrim" onClick={() => props.onClose()} />
      <section
        class="bring-in"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bring-in-title"
        onKeyDown={(event) => event.key === 'Escape' && (event.stopPropagation(), props.onClose())}
      >
        <header class="bring-head">
          <div class="bring-heading">
            <h1 id="bring-in-title">Bring in a conversation</h1>
            <p>
              Go on here with what you began in {either(names())}: its words, its tool calls, its folder. Their own
              files are only read.
            </p>
          </div>
          <input
            ref={find}
            class="field bring-find"
            type="search"
            aria-label="Find a conversation"
            placeholder="Find by its first words or its branch"
            value={typed()}
            onInput={(event) => setTyped(event.currentTarget.value)}
          />
          <button type="button" class="btn ghost bring-close" aria-label="Close" onClick={() => props.onClose()}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
        </header>
        <For each={problems()}>
          {(one) => (
            <p class="bring-problem" role="status">
              {one.name}'s conversations could not be read: {one.problem}
            </p>
          )}
        </For>

        <div class="bring-body">
          <nav class="bring-list" aria-label="Conversations by project">
            <Show when={listing()} fallback={<p class="fine bring-empty">Reading the conversations</p>}>
              <Show
                when={(listing()?.conversations.length ?? 0) + (listing()?.others.length ?? 0) > 0}
                fallback={
                  <p class="fine bring-empty">
                    No conversation of {either(Object.values(SOURCE_NAMES))} is kept on this computer.
                  </p>
                }
              >
                <Show when={typed().trim() && groups().length === 0 && others().length === 0}>
                  <p class="fine bring-empty">No conversation has those words.</p>
                </Show>
                <For each={groups()}>
                  {(group) => (
                    <section class="bring-group" aria-label={group.project.name}>
                      <h2 class="bring-group-head">
                        <FolderGlyph />
                        <span class="bring-group-name">{group.project.name}</span>
                        <span class="mono fine bring-path">{fromHome(group.project.path, home())}</span>
                        <span class="fine bring-count">{group.conversations.length}</span>
                      </h2>
                      <For each={listed(group.project.id, group.conversations)}>
                        {(one) => (
                          <button
                            type="button"
                            class="bring-row"
                            classList={{ done: Boolean(one.taskId) }}
                            aria-current={keyOf(one) === picked() ? 'true' : undefined}
                            onClick={() => pick(one)}
                          >
                            <span class="bring-row-title">
                              <Chip agentId={one.agent} short={markOf(one.agent)} />
                              <span class="bring-row-words">{one.title}</span>
                            </span>
                            <span class="fine bring-row-meta">{rowMeta(one)}</span>
                          </button>
                        )}
                      </For>
                      <Show when={!opened()[group.project.id] && group.conversations.length > AT_FIRST}>
                        <button
                          type="button"
                          class="btn small ghost bring-more"
                          aria-label={`Show ${group.conversations.length - AT_FIRST} more of ${group.project.name}`}
                          onClick={() => open(group.project.id)}
                        >
                          Show {group.conversations.length - AT_FIRST} more
                        </button>
                      </Show>
                    </section>
                  )}
                </For>
                <Show when={others().length > 0}>
                  <section class="bring-group bring-others" aria-label="Other folders">
                    <h2 class="bring-group-head">
                      <FolderGlyph />
                      <span class="bring-group-name">Other folders</span>
                      <span class="fine">not projects yet</span>
                    </h2>
                    <For each={opened()['\u0000others'] ? others() : others().slice(0, AT_FIRST)}>
                      {(one) => (
                        <div class="bring-other">
                          <span class="bring-other-chips">
                            <For each={one.agents}>{(agent) => <Chip agentId={agent} short={markOf(agent)} />}</For>
                          </span>
                          <span class="mono bring-other-folder" title={one.folder}>
                            {fromHome(one.folder, home())}
                          </span>
                          <span class="fine">{counted(one.count, 'conversation')}</span>
                          <button
                            type="button"
                            class="btn small"
                            aria-label={`Add as a project: ${fromHome(one.folder, home())}`}
                            disabled={busy()}
                            onClick={() => void adopt(one.folder)}
                          >
                            Add as a project
                          </button>
                        </div>
                      )}
                    </For>
                    <Show when={!opened()['\u0000others'] && others().length > AT_FIRST}>
                      <button
                        type="button"
                        class="btn small ghost bring-more"
                        aria-label={`Show ${others().length - AT_FIRST} more other folders`}
                        onClick={() => open('\u0000others')}
                      >
                        Show {others().length - AT_FIRST} more
                      </button>
                    </Show>
                  </section>
                </Show>
              </Show>
            </Show>
          </nav>

          <article class="bring-detail" aria-labelledby="bring-detail-title" aria-busy={reading()}>
            <Show
              when={detail()}
              fallback={
                <p class="fine bring-empty">
                  {reading()
                    ? 'Reading the conversation'
                    : listing() && order().length === 0 && (listing()?.others.length ?? 0) > 0 && !typed().trim()
                      ? 'Conversations are brought into a project. Add a folder as one, and its conversations are listed here.'
                      : ''}
                </p>
              }
            >
              {(one) => (
                <>
                  <span class="fine bring-where">
                    {projectOf(one())?.name ?? 'No project'} · <span class="mono">{fromHome(one().cwd, home())}</span>
                  </span>
                  <h2 id="bring-detail-title" class="bring-detail-title">
                    {one().title}
                  </h2>
                  <div class="bring-facts">
                    <Chip agentId={one().agent} short={markOf(one().agent)} />
                    <span>
                      {SOURCE_NAMES[one().agent] ?? one().agent}
                      <Show when={one().model}>
                        {' '}
                        · <span class="mono">{one().model}</span>
                      </Show>
                    </span>
                    <span class="dot">·</span>
                    <span>{ago(one().lastAt)}</span>
                    <span class="dot">·</span>
                    <span>{counted(one().turns, 'turn')}</span>
                    <span class="dot">·</span>
                    <span>{counted(one().toolCalls, 'tool call')}</span>
                    <Show when={one().branch}>
                      <span class="dot">·</span>
                      <span class="mono">{one().branch}</span>
                    </Show>
                  </div>

                  <div class="bring-part-head">
                    <h3 class="bring-k">What it changed</h3>
                    <span class="fine">{changedLine(one())}</span>
                  </div>
                  <Show when={(one().changed?.files.length ?? 0) > 0}>
                    <ul class="bring-files" aria-label="What it changed">
                      <For each={one().changed!.files}>
                        {(file) => (
                          <li>
                            <span class="bring-letter" title={file.kind}>
                              {file.kind === 'added' ? 'A' : file.kind === 'deleted' ? 'D' : 'M'}
                            </span>
                            <span class="mono bring-file">{file.path}</span>
                            <Show when={!file.binary} fallback={<span class="fine">binary</span>}>
                              <span class="bring-step-result">
                                <span class="add">+{file.added}</span>
                                <Show when={file.removed > 0}>
                                  {' '}
                                  <span class="del">−{file.removed}</span>
                                </Show>
                              </span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>

                  <div class="bring-part-head">
                    <h3 class="bring-k">Where it stopped</h3>
                    <Show when={one().saidBefore > 0 || all()}>
                      <button type="button" class="btn small ghost bring-all" onClick={() => setAll(!all())}>
                        {all() ? 'Show the last turns' : `Show all ${counted(one().turns, 'turn')}`}
                      </button>
                    </Show>
                  </div>
                  <Show when={one().saidBefore > 0}>
                    <p class="fine bring-before">
                      {all()
                        ? `The first ${counted(one().saidBefore, 'thing said', 'things said')} are left out: there is too much to show.`
                        : `${counted(one().saidBefore, 'thing', 'things')} said before these.`}
                    </p>
                  </Show>
                  <ol class="bring-said" aria-label="Where it stopped">
                    <For each={one().said}>
                      {(saying, index) => (
                        <li
                          class="bring-saying"
                          classList={{ you: saying.who === 'you', more: !headsRun(one(), index()) }}
                        >
                          <Show when={headsRun(one(), index())}>
                            <div class="bring-who">
                              <Show when={saying.who === 'agent'} fallback={<Chip agentId="you" short="You" />}>
                                <Chip agentId={one().agent} short={markOf(one().agent)} />
                              </Show>
                              <span>{saying.who === 'agent' ? agentName(one().agent) : 'You'}</span>
                              <Show when={index() === lastRun(one())}>
                                <span class="fine bring-last">
                                  last turn, {ago(one().said[one().said.length - 1]!.at)}
                                </span>
                              </Show>
                            </div>
                          </Show>
                          <Show when={saying.text}>
                            <p class="bring-say">{saying.text}</p>
                          </Show>
                          <Show when={saying.stepsBefore > 0}>
                            <p class="fine bring-steps-before">{counted(saying.stepsBefore, 'step')} before these</p>
                          </Show>
                          <Show when={saying.steps.length > 0}>
                            <ul class="bring-steps">
                              <For each={saying.steps}>
                                {(step) => (
                                  <li>
                                    <span class="mono bring-tool">{step.tool}</span>
                                    <span class="mono bring-what">{step.what}</span>
                                    <StepResult step={step} />
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ol>
                </>
              )}
            </Show>
          </article>
        </div>

        <Show when={problem()}>
          <p class="form-error bring-error" role="alert">
            {problem()}
          </p>
        </Show>
        <footer class="bring-foot">
          <span class="bring-happens">{detail() ? footLine(detail()!) : ''}</span>
          <button type="button" class="btn ghost" onClick={() => props.onClose()}>
            Not now
          </button>
          <Show
            when={detail()?.taskId}
            fallback={
              <button
                type="button"
                class="btn primary"
                disabled={!detail() || busy() || detail()?.taker.why === 'none'}
                onClick={() => void take()}
              >
                {busy() ? 'Bringing it in' : 'Go on with it here'}
              </button>
            }
          >
            <button type="button" class="btn primary" onClick={() => void take()}>
              Open its task
            </button>
          </Show>
        </footer>
      </section>
    </>
  );
}
