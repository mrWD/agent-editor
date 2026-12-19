import { createEffect, createMemo, createSignal, For, Match, on, Show, Switch, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { ago } from '../components/bits';
import { AiSearchPanel, createAiSearch } from '../components/ChecksAiSearch';
import { createIndexing, IndexingPanel } from '../components/ChecksIndexing';
import { aiMark, aiNote } from '../core/aisearch';
import { chatAgents, showChat } from '../core/chats';
import {
  addCheck,
  addLine,
  changedWords,
  checkNote,
  checksOf,
  foundIn,
  headNote,
  lastRunAt,
  onForProject,
  removeCheck,
  removeLine,
  runChecks,
  setLine,
  siteScope,
  standings,
  standingWords,
  stopCheck,
  testedBy,
  turnCheck,
  turnCheckHere,
  type Check,
  type CheckProblem,
  type DoneLine,
  type Tested,
} from '../core/checks';
import { indexMark, indexNote } from '../core/indexing';
import { arrange, openMenuAt, type MenuItem } from '../core/menu';
import { addChat, agentOf, sendPrompt, setChatWrites, state as store, type Task } from '../core/store';
import { mayHoldTests } from '../core/tests';
import { openInEditor } from '../core/work';
import { checkItems, doneLineItems } from '../menus/lists';
import { showMenu } from '../menus/show';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** The mark in front of a line of "Done when". */
function Mark(props: { state: 'done' | 'bad' | 'busy' | 'open' | 'off' | 'you'; big?: boolean }): JSX.Element {
  const sign = () => ({ done: '✓', bad: '!', busy: '…', open: '', off: '–', you: '' })[props.state];
  return (
    <span class={`check-mark ${props.state}`} classList={{ big: props.big }} aria-hidden="true">
      {sign()}
    </span>
  );
}

const markOf = (check: Check) => {
  if (check.state === 'running') return 'busy' as const;
  if (!check.on && check.state === 'none') return 'off' as const;
  if (check.stale || check.state === 'none') return 'open' as const;
  return check.state === 'passed' ? ('done' as const) : ('bad' as const);
};

/** What the agent is told about a check that failed. */
export function failedPrompt(check: Check): string {
  const end = (check.tail ?? '').split('\n').slice(-40).join('\n');
  // A line about the site is no command: the editor looked itself, and what it found is the proof.
  if (check.site) {
    return `The line of “Done when” “${check.title}” does not hold: \`${check.command}\`. What the editor found when it looked at the site of this task:\n\n\`\`\`\n${end}\n\`\`\`\n\nFix what it names, then say what you changed.`;
  }
  return `The check “${check.title}” (\`${check.command}\`) failed with exit code ${check.exitCode ?? 1}. The end of what it printed:\n\n\`\`\`\n${end}\n\`\`\`\n\nFix what it complains about, then say what you changed.`;
}

/** What is looked at of the site a task serves, beside the lines of "Done when". */
type SiteCheck = 'indexing' | 'aisearch';

/** The colour of a check's note in the list: red for what failed, quiet for the rest. */
const noteTone = (check: Check) => (check.state === 'failed' && !check.stale ? 'bad' : undefined);

/**
 * The Checks view of a task: "Done when". At the top, one line on how it
 * stands: how many lines are done, what failed and stands in the way of the
 * merge. On the left the lines, by where they come from: the project's own
 * commands, commands the user added, lines only a person can confirm, and the
 * lines about the site the task serves, which the editor checks itself. Under
 * them stands what is looked at of that site when asked (indexing, AI search),
 * which counts for nothing by itself: "Keep it true" under what one found
 * writes it down as a line.
 *
 * In the middle, the line that is picked. A check that failed says what it
 * names, and has its ways to the code: a test that failed opens at the line it
 * failed on, and the files it covers that this task changed are one press
 * away; a lint or type error opens at its line. "Ask agent to fix" hands what
 * it printed to the task's agent; the ▾ beside it hands it to another agent,
 * in a chat of its own.
 */
export function ChecksView(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const agentName = () => agentOf(props.task)?.name ?? 'the agent';
  const canAsk = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';
  const state = () => checksOf(taskId);
  const [picked, setPicked] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [draft, setDraft] = createSignal('');
  const [adding, setAdding] = createSignal(false);
  const [why, setWhy] = createSignal<string | null>(null);
  const [asked, setAsked] = createSignal<string | null>(null);
  /** The files each file of tests covers that the task changed, by the file of tests. A text: why it is not known. */
  const [tested, setTested] = createSignal<Record<string, Tested[] | string>>({});
  const indexing = createIndexing(taskId);
  const aiSearch = createAiSearch(taskId);

  const act = async (work: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  // The line shown in the middle: the one picked, else the first that needs a look.
  const shown = createMemo<{ check?: Check; line?: DoneLine; site?: SiteCheck } | null>(() => {
    const id = picked();
    if (id === 's:indexing' || id === 's:aisearch') return { site: id === 's:indexing' ? 'indexing' : 'aisearch' };
    const known = state();
    if (!known) return null;
    const check = known.checks.find((one) => `c:${one.id}` === id);
    if (check) return { check };
    const line = known.lines.find((one) => `l:${one.id}` === id);
    if (line) return { line };
    const first =
      known.checks.find((one) => one.on && one.state === 'failed' && !one.stale) ??
      known.checks.find((one) => one.on) ??
      known.checks[0];
    if (first) return { check: first };
    return known.lines[0] ? { line: known.lines[0] } : null;
  });
  const isShown = (id: string) => {
    const now = shown();
    if (now?.site) return id === `s:${now.site}`;
    return (now?.check ? `c:${now.check.id}` : `l:${now?.line?.id}`) === id;
  };
  const anyOn = () => (state()?.checks ?? []).some((check) => check.on);
  const everRun = () => (state()?.checks ?? []).some((check) => check.state !== 'none');
  const checks = () => state()?.checks ?? [];
  const projectChecks = () => checks().filter((check) => !check.site && check.from !== 'you');
  const ownChecks = () => checks().filter((check) => !check.site && check.from === 'you');
  const siteChecks = () => checks().filter((check) => check.site);

  const add = (as: 'line' | 'command') =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const text = draft().trim();
      if (!text) return;
      await (as === 'line' ? addLine(taskId, text) : addCheck(taskId, text));
      setDraft('');
    });

  const openFile = (path: string, line: number, column?: number) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line, column), 0);
  };
  /** Opens several files in the code, the first of them in front. */
  const openFiles = (files: { path: string; line: number }[]) => {
    go(taskHref(taskId, 'code'));
    [...files].reverse().forEach((file, at) => setTimeout(() => openInEditor(taskId, file.path, file.line), at * 80));
  };

  /** The places a check's output names: the tests that failed, and everything else. */
  const failedTests = (check: Check) => (check.problems ?? []).filter((found) => found.test !== undefined);
  const otherProblems = (check: Check) => (check.problems ?? []).filter((found) => found.test === undefined);

  // What the files of tests that failed cover is read when their check is shown, and again after each run.
  createEffect(
    on(
      () => {
        const check = shown()?.check;
        if (!check || check.state !== 'failed') return '';
        return `${check.at ?? 0}\n${[...new Set(failedTests(check).map((found) => found.path))].join('\n')}`;
      },
      (key) => {
        const paths = key.split('\n').slice(1).filter(Boolean);
        for (const path of paths) {
          testedBy(taskId, path)
            .then((files) => setTested((all) => ({ ...all, [path]: files })))
            .catch((error: unknown) => setTested((all) => ({ ...all, [path]: message(error) })));
        }
      },
    ),
  );

  /** The other agents a fix can be handed to: each in a new chat of this task, which may change files. */
  const others = () => chatAgents(store.agents).filter((agent) => agent.id !== props.task.info.agentId);
  const askOther = (check: Check, agentId: string) =>
    act(async () => {
      const chatId = await addChat(taskId, agentId);
      await setChatWrites(chatId, true);
      showChat(taskId, chatId);
      await sendPrompt(taskId, failedPrompt(check), [], [], chatId);
      setAsked(check.id);
    });
  const otherMenu = (event: MouseEvent, check: Check) => {
    const button = event.currentTarget as HTMLElement;
    const box = button.getBoundingClientRect();
    const items: MenuItem[] = others().map((agent) => ({
      group: 'agent',
      label: `Ask ${agent.name} to fix, in a new chat that may change files`,
      disabled: busy() ? 'Wait for what was asked to end.' : undefined,
      run: () => askOther(check, agent.id),
    }));
    openMenuAt({
      x: Math.max(8, box.right - 320),
      y: box.bottom + 4,
      rows: arrange(items),
      label: 'Ask another agent to fix',
      byKeys: event.detail === 0,
      opener: button,
    });
  };

  const CheckRow = (row: { check: Check }) => {
    const check = () => row.check;
    const named = () => (check().state === 'failed' && !check().stale ? otherProblems(check()) : []);
    return (
      <>
        <li
          class="check-row"
          onContextMenu={(event) =>
            showMenu(
              event,
              checkItems(
                check(),
                { busy: busy(), canAsk: canAsk(), agentName: agentName() },
                {
                  show: () => setPicked(`c:${check().id}`),
                  run: () => act(() => runChecks(taskId, check().id)),
                  stop: () => act(() => stopCheck(taskId, check().id)),
                  send: () => act(() => sendPrompt(taskId, failedPrompt(check()))),
                  turn: () => act(() => turnCheck(taskId, check().id, !onForProject(check()))),
                  turnHere: () => act(() => turnCheckHere(taskId, check().id, !check().on)),
                  remove: () => act(() => removeCheck(taskId, check().id)),
                },
              ),
              check().title,
            )
          }
        >
          <button
            type="button"
            class="check-pick"
            aria-current={isShown(`c:${check().id}`) ? 'true' : undefined}
            onClick={() => setPicked(`c:${check().id}`)}
          >
            <Mark state={markOf(check())} />
            <span class="check-title">{check().title}</span>
            <span class="check-cmd mono" title={check().command}>
              {check().command}
            </span>
            <span class="fine check-note" data-tone={noteTone(check())}>
              {checkNote(check())}
            </span>
          </button>
          <Show
            when={check().state === 'running'}
            fallback={
              <button
                type="button"
                class="btn tiny ghost"
                aria-label={`Run ${check().title}`}
                disabled={busy() || !check().on}
                title={check().on ? undefined : 'It is off: turn it on to run it'}
                onClick={() => act(() => runChecks(taskId, check().id))}
              >
                Run
              </button>
            }
          >
            <button
              type="button"
              class="btn tiny ghost"
              aria-label={`Stop ${check().title}`}
              disabled={busy()}
              onClick={() => act(() => stopCheck(taskId, check().id))}
            >
              Stop
            </button>
          </Show>
        </li>
        <Show when={named()[0]}>
          {(first) => (
            <li class="check-names" aria-label={`What ${check().title} names`}>
              <span class="check-says">{first().message}</span>
              <span class="check-where">
                <button
                  type="button"
                  class="link-button mono"
                  title={`Open ${first().path} at line ${first().line}`}
                  onClick={() => openFile(first().path, first().line, first().column ?? undefined)}
                >
                  {fileName(first().path)}:{first().line}
                </button>
                <Show when={named().length > 1}>
                  <span class="fine">and {named().length - 1} more</span>
                </Show>
                <button
                  type="button"
                  class="btn tiny"
                  onClick={() => openFile(first().path, first().line, first().column ?? undefined)}
                >
                  Open at line {first().line}
                </button>
              </span>
            </li>
          )}
        </Show>
      </>
    );
  };

  /** One test that failed: its name, what went wrong, and the ways to the code. */
  const FailedTest = (row: { found: CheckProblem }) => {
    const found = () => row.found;
    const covered = () => tested()[found().path];
    const files = () => (Array.isArray(covered()) ? (covered() as Tested[]) : []);
    return (
      <li class="check-failed" aria-label={found().test}>
        <div class="check-failed-head">
          <strong>{found().test}</strong>
          <span class="fine">in {fileName(found().path)}</span>
          <span class="grow" />
          <button type="button" class="btn tiny" onClick={() => openFile(found().path, found().line, found().column)}>
            Open the test
          </button>
          <button
            type="button"
            class="btn tiny"
            disabled={files().length === 0}
            title={
              typeof covered() === 'string'
                ? (covered() as string)
                : covered() === undefined
                  ? 'Reading what it imports'
                  : files().length === 0
                    ? 'It imports no file this task changed'
                    : undefined
            }
            onClick={() => openFiles(files())}
          >
            Open the tested files
          </button>
        </div>
        <span class="check-failed-says">{found().message}</span>
        <dl class="check-failed-where">
          <dt>The test</dt>
          <dd>
            <button
              type="button"
              class="link-button mono"
              onClick={() => openFile(found().path, found().line, found().column)}
            >
              {found().path}:{found().line}
            </button>
          </dd>
          <dd class="fine">where it failed</dd>
          <Show
            when={files().length > 0}
            fallback={
              <>
                <dt>Tested files</dt>
                <dd class="fine check-failed-none">
                  {typeof covered() === 'string'
                    ? (covered() as string)
                    : covered() === undefined
                      ? 'Reading what it imports'
                      : 'It imports no file this task changed'}
                </dd>
                <dd />
              </>
            }
          >
            <For each={files()}>
              {(file, at) => (
                <>
                  <dt>{at() === 0 ? 'Tested files' : ''}</dt>
                  <dd>
                    <button type="button" class="link-button mono" onClick={() => openFile(file.path, file.line)}>
                      {file.path}:{file.line}
                    </button>
                  </dd>
                  <dd class="fine">
                    <Show when={file.names.length > 0}>
                      <span class="mono">{file.names.slice(0, 2).join(', ')}</span>
                      {file.names.length > 2 ? ` and ${file.names.length - 2} more` : ''} ·{' '}
                    </Show>
                    <Show when={!file.new && file.added !== null} fallback={changedWords(file)}>
                      <span
                        class="mono"
                        title="Lines this task added to the file and took out of it, as git counts them"
                      >
                        {changedWords(file)}
                      </span>
                    </Show>
                    {file.steps > 1 ? ' · through an import' : ''}
                  </dd>
                </>
              )}
            </For>
          </Show>
        </dl>
      </li>
    );
  };

  const Group = (group: { id: string; title: string; from?: string; children: JSX.Element }) => (
    <section class="checks-group" aria-labelledby={`${group.id}-${taskId}`}>
      <h3 class="checks-kicker" id={`${group.id}-${taskId}`}>
        {group.title}
        <Show when={group.from}>
          <span> · {group.from}</span>
        </Show>
      </h3>
      <ul class="check-list">{group.children}</ul>
    </section>
  );

  return (
    <div class="checks">
      <section class="checks-sum" aria-label="How the checks stand">
        <Show when={state()} fallback={<p class="fine">Reading the checks</p>}>
          {(known) => (
            <>
              <span class="checks-strip" role="img" aria-label={standingWords(known()).done}>
                <For each={standings(known())}>{(one) => <span class={one} />}</For>
              </span>
              <p class="checks-says" role="status">
                <strong>{standingWords(known()).done}</strong>
                <Show when={standingWords(known()).failed}>
                  {(failed) => (
                    <>
                      <span class="fine"> · </span>
                      <span class="checks-bad">{failed()}</span>
                      <span class="fine"> · they stand in the way of "Merge now"</span>
                    </>
                  )}
                </Show>
                <Show when={standingWords(known()).rest}>{(rest) => <span class="fine"> · {rest()}</span>}</Show>
              </p>
              <span class="grow" />
              <Show when={lastRunAt(known())}>{(at) => <span class="fine">last run {ago(at())}</span>}</Show>
            </>
          )}
        </Show>
        <button
          type="button"
          class="btn small"
          disabled={busy() || !anyOn() || (state()?.running ?? 0) > 0}
          onClick={() => act(() => runChecks(taskId))}
        >
          {(state()?.running ?? 0) > 0 ? 'Running' : everRun() ? 'Run all again' : 'Run all'}
        </button>
      </section>
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>

      <div class="checks-body">
        <section class="git checks-side" aria-label="Done when">
          <Show when={state() && state()!.total === 0 && state()!.checks.length === 0}>
            <p class="fine">
              No checks were found in this project: it has no lint, type or test command in its own files. Add a command
              or a line below.
            </p>
          </Show>
          <Show when={projectChecks().length > 0}>
            <Group id="checks-project" title="From the project" from={foundIn(projectChecks())}>
              <For each={projectChecks()}>{(check) => <CheckRow check={check} />}</For>
            </Group>
          </Show>
          <Show when={ownChecks().length > 0}>
            <Group id="checks-own" title="Commands you added">
              <For each={ownChecks()}>{(check) => <CheckRow check={check} />}</For>
            </Group>
          </Show>
          <Show when={(state()?.lines.length ?? 0) > 0}>
            <Group id="checks-lines" title="Lines you confirm" from="this task">
              <For each={state()?.lines ?? []}>
                {(line) => (
                  <li
                    class="check-row"
                    onContextMenu={(event) =>
                      showMenu(
                        event,
                        doneLineItems(
                          line,
                          { busy: busy() },
                          {
                            show: () => setPicked(`l:${line.id}`),
                            set: (done) => act(() => setLine(taskId, line.id, done)),
                            remove: () => act(() => removeLine(taskId, line.id)),
                          },
                        ),
                        line.text,
                      )
                    }
                  >
                    <button
                      type="button"
                      class="check-pick line"
                      aria-current={isShown(`l:${line.id}`) ? 'true' : undefined}
                      onClick={() => setPicked(`l:${line.id}`)}
                    >
                      <Mark state={line.done ? 'done' : 'you'} />
                      <span class="check-title">{line.text}</span>
                      <span class="fine check-note">
                        {line.done ? 'you said it is done' : 'waiting for your OK'}
                        {line.from === 'issue' ? ' · from the issue' : ''}
                      </span>
                    </button>
                    <Show when={!line.done}>
                      <button
                        type="button"
                        class="btn tiny"
                        aria-label={`Confirm: ${line.text}`}
                        disabled={busy()}
                        onClick={() => act(() => setLine(taskId, line.id, true))}
                      >
                        Confirm
                      </button>
                    </Show>
                  </li>
                )}
              </For>
            </Group>
          </Show>
          <Show when={siteChecks().length > 0}>
            <Group id="checks-site" title="The site" from="the editor looks itself">
              <For each={siteChecks()}>{(check) => <CheckRow check={check} />}</For>
            </Group>
          </Show>

          <div class="git-block checks-add">
            <button
              type="button"
              class="btn tiny ghost checks-add-open"
              aria-expanded={adding()}
              onClick={() => setAdding(!adding())}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true">
                <path d="M6 1v10M1 6h10" stroke-width="1.5" />
              </svg>
              Add a line
            </button>
            <Show when={adding()}>
              <label class="sr-only" for={`check-add-${taskId}`}>
                Add a line
              </label>
              <input
                id={`check-add-${taskId}`}
                class="field"
                placeholder="What must be true, or a command that checks it"
                value={draft()}
                onInput={(event) => setDraft(event.currentTarget.value)}
              />
              <div class="actions">
                <button
                  type="button"
                  class="btn tiny"
                  disabled={busy() || draft().trim() === ''}
                  onClick={() => add('line')}
                >
                  Add as a line I confirm
                </button>
                <button
                  type="button"
                  class="btn tiny"
                  disabled={busy() || draft().trim() === ''}
                  onClick={() => add('command')}
                >
                  Add as a command to run
                </button>
              </div>
              <span class="fine">
                Checks come from the project's own files and count for every task of the project. Lines you confirm
                belong to this task; a task list in its issue becomes such lines. A line about the site, such as{' '}
                <span class="mono">indexing: no new errors</span>, is checked by the editor itself when it is added as a
                command.
              </span>
            </Show>
          </div>

          <section class="checks-group checks-aside" aria-labelledby={`site-checks-${taskId}`}>
            <h3 class="checks-kicker" id={`site-checks-${taskId}`}>
              Not counted <span>· looked at when you ask</span>
            </h3>
            <ul class="check-list">
              <li class="check-row">
                <button
                  type="button"
                  class="check-pick line"
                  aria-current={isShown('s:indexing') ? 'true' : undefined}
                  onClick={() => setPicked('s:indexing')}
                >
                  <Mark state={indexMark(indexing.state())} />
                  <span class="check-title">Indexing</span>
                  <span class="fine check-note">{indexNote(indexing.state())}</span>
                </button>
              </li>
              <li class="check-row">
                <button
                  type="button"
                  class="check-pick line"
                  aria-current={isShown('s:aisearch') ? 'true' : undefined}
                  onClick={() => setPicked('s:aisearch')}
                >
                  <Mark state={aiMark(aiSearch.kept(), aiSearch.looking())} />
                  <span class="check-title">AI search</span>
                  <span class="fine check-note">{aiNote(aiSearch.kept(), aiSearch.looking())}</span>
                </button>
              </li>
            </ul>
            <span class="fine">
              Gone through when you ask, on this task's own service. Neither counts toward “Done when” by itself: “Keep
              it true” under what one found adds a line that does.
            </span>
          </section>
        </section>

        <section class="center checks-main" aria-label={shown()?.check?.title ?? shown()?.line?.text ?? 'The line'}>
          <Switch
            fallback={
              <div class="center-note">
                <h2>{state() ? 'Nothing to check yet' : 'Reading the checks'}</h2>
                <Show when={state()}>
                  <p>Add a command or a line on the left. A project with a lint or test command brings its checks.</p>
                </Show>
              </div>
            }
          >
            <Match when={shown()?.site === 'indexing'}>
              <IndexingPanel indexing={indexing} taskId={taskId} cwd={props.task.info.cwd} />
            </Match>
            <Match when={shown()?.site === 'aisearch'}>
              <AiSearchPanel
                ai={aiSearch}
                taskId={taskId}
                agentName={agentName()}
                canAsk={canAsk()}
                cwd={props.task.info.cwd}
              />
            </Match>
            <Match when={shown()?.check}>
              {(check) => (
                <div class="diff-body check-detail checks-detail">
                  <div class="checks-head">
                    <Mark state={markOf(check())} big />
                    <h2>{check().title}</h2>
                    <span class="fine check-note" data-tone={noteTone(check())}>
                      {headNote(check())}
                    </span>
                    <span class="grow" />
                    <Show
                      when={check().state === 'running'}
                      fallback={
                        <button
                          type="button"
                          class="btn small"
                          disabled={busy()}
                          onClick={() => act(() => runChecks(taskId, check().id))}
                        >
                          {check().state === 'none' ? 'Run' : 'Run again'}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="btn small"
                        disabled={busy()}
                        onClick={() => act(() => stopCheck(taskId, check().id))}
                      >
                        Stop
                      </button>
                    </Show>
                    <Show when={check().state === 'failed'}>
                      <span class="split-button">
                        <button
                          type="button"
                          class="btn small primary"
                          disabled={busy() || !canAsk()}
                          title={
                            canAsk()
                              ? `${agentName()}, the agent of this task, gets what it printed`
                              : `${agentName()} is working. Ask when its turn ends.`
                          }
                          onClick={() =>
                            act(async () => {
                              await sendPrompt(taskId, failedPrompt(check()));
                              setAsked(check().id);
                            })
                          }
                        >
                          Ask agent to fix
                        </button>
                        <Show when={others().length > 0}>
                          <button
                            type="button"
                            class="btn small primary split-more"
                            aria-label="Ask another agent to fix"
                            aria-haspopup="menu"
                            disabled={busy()}
                            onClick={(event) => otherMenu(event, check())}
                          >
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                              <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.8" />
                            </svg>
                          </button>
                        </Show>
                      </span>
                    </Show>
                  </div>
                  <p class="check-command">
                    <code>{check().command}</code>
                    <span class="fine">
                      {check().from === 'you' ? 'added by you' : `from ${check().from}`}
                      <Show when={check().at}> · last run {ago(check().at!)}</Show>
                      <Show when={check().state === 'failed'}> · the task's agent: {agentName()}</Show>
                    </span>
                    <span class="grow" />
                    <Show when={check().site}>
                      <button
                        type="button"
                        class="btn tiny ghost"
                        disabled={busy()}
                        onClick={() => act(() => turnCheckHere(taskId, check().id, !check().on))}
                      >
                        {check().on ? 'Turn off for this task' : 'Turn on for this task'}
                      </button>
                    </Show>
                    <Show when={!check().site?.own}>
                      <button
                        type="button"
                        class="btn tiny ghost"
                        disabled={busy()}
                        onClick={() => act(() => turnCheck(taskId, check().id, !onForProject(check())))}
                      >
                        {onForProject(check()) ? 'Turn off for this project' : 'Turn on for this project'}
                      </button>
                    </Show>
                    <Show when={check().from === 'you' || check().site?.own}>
                      <button
                        type="button"
                        class="btn tiny ghost"
                        disabled={busy()}
                        onClick={() => act(() => removeCheck(taskId, check().id))}
                      >
                        Remove
                      </button>
                    </Show>
                  </p>
                  <Show when={asked() === check().id}>
                    <p class="fine" role="status">
                      Asked. What it printed went along; the conversation shows the answer.
                    </p>
                  </Show>
                  <Show when={siteScope(check())}>
                    {(scope) => (
                      <p class="diff-note">
                        The editor checks this line itself, on the service of this task: no command of the project runs.{' '}
                        {scope()}
                      </p>
                    )}
                  </Show>
                  <Show when={check().stale}>
                    <p class="diff-note">The files changed after this run. Run it again to know how it stands now.</p>
                  </Show>
                  <Show when={failedTests(check()).length > 0}>
                    <section class="checks-part" aria-labelledby={`what-failed-${taskId}`}>
                      <div class="checks-part-head">
                        <h3 class="checks-kicker" id={`what-failed-${taskId}`}>
                          What failed
                        </h3>
                        <span class="fine">Tested files: what the test imports that this task changed</span>
                      </div>
                      <ul class="check-failed-list">
                        <For each={failedTests(check())}>{(found) => <FailedTest found={found} />}</For>
                      </ul>
                    </section>
                  </Show>
                  <Show when={otherProblems(check()).length > 0}>
                    <section class="checks-part" aria-labelledby={`what-names-${taskId}`}>
                      <h3 class="checks-kicker" id={`what-names-${taskId}`}>
                        {failedTests(check()).length > 0 ? 'Other places it names' : 'What it names'}
                      </h3>
                      <div class="problems">
                        <For each={otherProblems(check())}>
                          {(found) => (
                            <button
                              type="button"
                              class="problem"
                              title={`Open ${found.path} at line ${found.line}`}
                              onClick={() => openFile(found.path, found.line, found.column)}
                            >
                              <span class={`problem-mark ${found.severity}`} aria-hidden="true">
                                {found.severity === 'error' ? '!' : '?'}
                              </span>
                              <span class="problem-text">{found.message}</span>
                              <span class="mono muted">
                                {found.path}:{found.line}
                              </span>
                              <span class="problem-open fine">
                                {mayHoldTests(found.path) ? 'Open the test' : `Open at line ${found.line}`}
                              </span>
                            </button>
                          )}
                        </For>
                      </div>
                    </section>
                  </Show>
                  <Show
                    when={check().tail}
                    fallback={
                      <p class="diff-note">
                        {check().state === 'running' ? 'Nothing printed yet.' : 'It has not been run in this task.'}
                      </p>
                    }
                  >
                    <section class="checks-part grows" aria-labelledby={`printed-${taskId}`}>
                      <div class="checks-part-head">
                        <h3 class="checks-kicker" id={`printed-${taskId}`}>
                          {check().site ? 'What it found' : 'What it printed'}
                          {check().state === 'running' ? ' so far' : ''}
                        </h3>
                        <span class="fine">the end, {check().tail!.split('\n').length} lines</span>
                      </div>
                      <pre class="check-output" aria-label={`Output of ${check().title}`}>
                        {check().tail}
                      </pre>
                    </section>
                  </Show>
                </div>
              )}
            </Match>
            <Match when={shown()?.line}>
              {(line) => (
                <div class="diff-body check-detail checks-detail">
                  <div class="checks-head">
                    <Mark state={line().done ? 'done' : 'you'} big />
                    <h2>{line().text}</h2>
                    <span class="fine">{line().done ? 'You said it is done' : 'Waiting for your OK'}</span>
                  </div>
                  <p class="diff-note">
                    No command can check this, so it counts as done when you say so.
                    {line().from === 'issue' ? ' It comes from the task list of the issue.' : ''}
                  </p>
                  <div class="actions">
                    <Show
                      when={!line().done}
                      fallback={
                        <button
                          type="button"
                          class="btn"
                          disabled={busy()}
                          onClick={() => act(() => setLine(taskId, line().id, false))}
                        >
                          Not done after all
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="btn primary"
                        disabled={busy()}
                        onClick={() => act(() => setLine(taskId, line().id, true))}
                      >
                        Yes, this is done
                      </button>
                      <button
                        type="button"
                        class="btn"
                        aria-expanded={why() !== null}
                        onClick={() => setWhy(why() === null ? '' : null)}
                      >
                        Not yet
                      </button>
                    </Show>
                    <Show when={line().from === 'you'}>
                      <button
                        type="button"
                        class="btn ghost"
                        disabled={busy()}
                        onClick={() => act(() => removeLine(taskId, line().id))}
                      >
                        Remove
                      </button>
                    </Show>
                  </div>
                  <Show when={why() !== null && !line().done}>
                    <label class="fine" for={`why-${taskId}`}>
                      What is missing? {agentName()} is told.
                    </label>
                    <textarea
                      id={`why-${taskId}`}
                      class="git-message"
                      rows="3"
                      value={why() ?? ''}
                      onInput={(event) => setWhy(event.currentTarget.value)}
                    />
                    <div class="actions">
                      <button
                        type="button"
                        class="btn"
                        disabled={busy() || !canAsk() || (why() ?? '').trim() === ''}
                        onClick={() =>
                          act(async () => {
                            await sendPrompt(
                              taskId,
                              `This is not done yet: “${line().text}”.\n\n${(why() ?? '').trim()}\n\nPlease take care of it.`,
                            );
                            setWhy(null);
                          })
                        }
                      >
                        Send to {agentName()}
                      </button>
                    </div>
                  </Show>
                </div>
              )}
            </Match>
          </Switch>
        </section>
      </div>
    </div>
  );
}
