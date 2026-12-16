import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import {
  aiBaseLine,
  aiForAgent,
  aiHeadline,
  crawlerDoors,
  crawlerGroups,
  crawlerRobots,
  llmsLine,
  modelNote,
  pageGroups,
  readAiKept,
  readAiSearch,
  taskFromAi,
  type AiKept,
  type AiLevel,
  type AiLine,
  type AiResult,
} from '../core/aisearch';
import { core } from '../core/client';
import { remember } from '../core/kept';
import { addShown } from '../core/previewState';
import { createPageTalk } from '../core/standing';
import { sendPrompt } from '../core/store';
import { KeepAiSearch } from './KeepTrue';
import { Marked, TASK_DRAFT } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How long the page is given to begin loading in its frame, and to come to rest once it has. */
const START = 8000;
const REST = 4000;
/** The name this window knows this computer by, which the frame of the page uses too. */
const frameHost = location.hostname === 'localhost' ? 'localhost' : '127.0.0.1';

/** A message for the task's agent that was prepared and not sent. */
export type ModelMessage = { what: 'draft' | 'question'; title: string; text: string; said: string };

export type AiSearch = ReturnType<typeof createAiSearch>;

/**
 * The look at the site of a task for the block "AI search" in Checks. The core
 * reads and judges (see `seo::aisearch` there) and keeps what it found with the
 * task. This shows the page in a frame nobody sees, to hand it to the core as
 * it stands after its scripts ran; without that the core cannot say how much
 * of the page's text is in the HTML. It is made once for the Checks of a task.
 */
export function createAiSearch(taskId: string) {
  const [kept, setKept] = createSignal<AiKept | null>(null);
  const [looking, setLooking] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  /** The page that is shown to be asked how it stands. Its frame is there only while there is one. */
  const [frameUrl, setFrameUrl] = createSignal<string | null>(null);
  const [message, setMessage] = createSignal<ModelMessage | null>(null);
  const [preparing, setPreparing] = createSignal<ModelMessage['what'] | null>(null);
  const talk = createPageTalk();
  let frame: HTMLIFrameElement | undefined;
  let gone = false;
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  const load = async () => {
    try {
      setKept(readAiKept(await core.request('aisearch.get', { taskId })));
    } catch {
      // An older core that knows no AI crawlers: the block then says so when it is opened.
    }
  };

  /** The page as it stands after its scripts ran, or `null` when it could not be shown here. */
  const standing = async (path: string): Promise<string | null> => {
    try {
      const way = await core.request<{ port: number }>('aisearch.frame', { taskId, origin: location.origin });
      const origin = `http://${frameHost}:${way.port}`;
      // A frame of its own for each look: one that stood on the same address would load nothing anew.
      setFrameUrl(null);
      await tick();
      setFrameUrl(origin + path);
      const page = frame?.contentWindow;
      if (!page || !(await talk.heard(page, origin, 'ready', undefined, START))) return null;
      const stands = await talk.standingOf(page, origin, REST);
      return stands?.html ?? null;
    } catch {
      return null;
    } finally {
      setFrameUrl(null);
    }
  };

  let run = 0;
  const look = async () => {
    const now = kept();
    if (!now || looking()) return;
    const mine = ++run;
    setLooking(true);
    setProblem(null);
    try {
      const html = now.service ? await standing(now.path) : null;
      if (mine !== run || gone) return;
      // The core is told which page was shown: the page it reads and the page handed over are then one.
      const answer = await core.request('aisearch.check', {
        taskId,
        path: now.path,
        shown: html ? { html } : null,
      });
      if (mine !== run || gone) return;
      const result = readAiSearch(answer);
      setKept((before) => (before ? { ...before, result } : before));
    } catch (error) {
      if (mine === run && !gone) setProblem(said(error));
    } finally {
      if (mine === run) setLooking(false);
    }
    void load();
  };

  const keep = async (change: { service?: string; path?: string }) => {
    setProblem(null);
    try {
      await core.request('aisearch.set', { taskId, ...change });
    } catch (error) {
      setProblem(said(error));
    }
    await load();
  };

  /** Has the core write the message for the agent. Nothing is sent: the message is shown first. */
  const prepare = async (what: ModelMessage['what']) => {
    if (preparing()) return;
    setPreparing(what);
    setProblem(null);
    try {
      if (what === 'draft') {
        const made = await core.request<{ message: string; pages: number }>('aisearch.draft', { taskId });
        const pages = made.pages === 1 ? 'one page' : `${made.pages} pages`;
        setMessage({
          what,
          title: 'Draft llms.txt',
          text: made.message,
          said: `The message names ${pages} of the site, with their titles and headings.`,
        });
      } else {
        const made = await core.request<{ message: string; words: number; cut: boolean }>('aisearch.question', {
          taskId,
        });
        setMessage({
          what,
          title: 'Ask a model',
          text: made.message,
          said: `The message carries the text of the page as its server sends it: ${made.words} words${made.cut ? ', cut where it grew too long' : ''}.`,
        });
      }
    } catch (error) {
      setProblem(said(error));
    } finally {
      setPreparing(null);
    }
  };

  onMount(() => {
    window.addEventListener('message', talk.onMessage);
    void load();
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      // A service of the task came up or went down, or another address was given for the site
      // (here or under Indexing): what is looked at may be another now.
      // A line of “Done when” looked too: what it found is what is kept now.
      const told = ['run.changed', 'site.changed', 'aisearch.changed'];
      if (event.data?.taskId === taskId && told.includes(event.event)) void load();
    });
    onCleanup(() => {
      gone = true;
      stop();
      window.removeEventListener('message', talk.onMessage);
      talk.forget();
    });
  });

  /**
   * The frame the page is shown in, to be asked how it stands. Nobody looks at it: it stands off
   * screen, as wide as a desktop window.
   */
  const Frame = (): JSX.Element => (
    <Show when={frameUrl()} keyed>
      {(url) => (
        <iframe
          ref={frame}
          class="seo-base-frame"
          title="The page of this task, to read it as it stands"
          aria-hidden="true"
          tabindex="-1"
          // It may run its scripts, as the page in the Preview does, and nothing more: no window of its own, no question to the user.
          sandbox="allow-scripts allow-same-origin allow-forms"
          src={url}
          style={{ width: '1280px' }}
        />
      )}
    </Show>
  );

  return { kept, looking, problem, message, setMessage, preparing, look, keep, prepare, Frame };
}

const LEVEL_NAME: Record<AiLevel, string> = {
  error: 'Error',
  warning: 'Warning',
  note: 'Note',
  good: 'As it should be',
};
const LEVEL_TONE: Record<AiLevel, { level?: string; tone?: string }> = {
  error: { level: 'breaking' },
  warning: { level: 'careful' },
  note: {},
  good: { tone: 'good' },
};

function Level(props: { level: AiLevel; fresh: boolean }): JSX.Element {
  return (
    <span class="ai-level">
      <span class="tag" data-level={LEVEL_TONE[props.level].level} data-tone={LEVEL_TONE[props.level].tone}>
        {LEVEL_NAME[props.level]}
      </span>
      <Show when={props.fresh}>
        <span class="tag accent">new</span>
      </Show>
    </span>
  );
}

/** Lines of the block: how each thing stands, and under it why that matters. */
function Lines(props: { list: AiLine[]; label: string }): JSX.Element {
  return (
    <ul class="ai-lines" aria-label={props.label}>
      <For each={props.list}>
        {(line) => (
          <li classList={{ error: line.level === 'error', good: line.level === 'good' }}>
            <Level level={line.level} fresh={line.against === 'new'} />
            <span class="seo-said">
              <Marked text={line.text} />
              <span class="fine ai-why">{line.why}</span>
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

/**
 * The block "AI search": the crawlers of AI companies, the files a site writes
 * for models, and how one page stands for an AI search that would quote it.
 */
export function AiSearchPanel(props: {
  ai: AiSearch;
  taskId: string;
  /** What the task's agent is called, and whether it can be sent a message now. */
  agentName: string;
  canAsk: boolean;
}): JSX.Element {
  const kept = () => props.ai.kept();
  const result = () => kept()?.result ?? null;
  const [handed, setHanded] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [sendProblem, setSendProblem] = createSignal<string | null>(null);

  const show = (found: AiResult) => {
    const made = aiForAgent(found);
    addShown(props.taskId, made.title, made.text);
    setHanded(true);
  };
  const writeTask = (found: AiResult) => {
    remember(TASK_DRAFT, { ...taskFromAi(found), taskId: props.taskId, what: 'found' });
    location.hash = '#/';
  };
  const standsOut = (found: AiResult) =>
    [...found.crawlers, ...found.page, ...found.llms].some((one) => one.level === 'error' || one.level === 'warning');
  const send = async (text: string) => {
    if (sending()) return;
    setSending(true);
    setSendProblem(null);
    try {
      await sendPrompt(props.taskId, text);
      props.ai.setMessage(null);
    } catch (error) {
      setSendProblem(said(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <div class="diff-head">
        <h2>AI search</h2>
        <span class="fine">Whether the crawlers of AI companies can read the site, and quote its pages</span>
        <span class="grow" />
        <button
          type="button"
          class="btn small"
          disabled={!kept() || props.ai.looking()}
          onClick={() => void props.ai.look()}
        >
          {props.ai.looking() ? 'Looking' : result() ? 'Look again' : 'Look at the site'}
        </button>
      </div>
      <section class="diff-body check-detail site-check" aria-label="AI search">
        <Show when={props.ai.problem()}>
          <p class="banner danger flush" role="alert">
            <span class="grow">{props.ai.problem()}</span>
          </p>
        </Show>
        <Show
          when={result()}
          fallback={
            <Show when={kept() && !props.ai.looking()}>
              <p class="diff-note">
                The site was not looked at in this task yet. A look reads the site's robots.txt for each of the{' '}
                {kept()!.crawlers} crawlers of AI companies that are known, asks this task's own service for two pages
                under each one's name, reads llms.txt, and goes through one page rule by rule. It asks no other site and
                no model.
              </p>
            </Show>
          }
        >
          {(found) => (
            <>
              <h3 class="api-run-title">{aiHeadline(found())}</h3>
              <p class="fine" role="status" aria-label="Against the base">
                {aiBaseLine(found())}
              </p>

              <section aria-label="Crawlers" class="site-part">
                <h3 class="api-level">
                  Crawlers <span class="fine">{found().crawlers.length}</span>
                </h3>
                <p class="fine">
                  What robots.txt tells each crawler, and what the server answers when a page is asked for under its
                  name (<span class="mono">/</span>
                  <Show when={found().second}>
                    {' '}
                    and <span class="mono">{found().second}</span>
                  </Show>
                  ), set against what a browser gets.
                  <Show when={found().robots.note}> /robots.txt: {found().robots.note}</Show>
                </p>
                {/* Reached with the keyboard too: a wide table scrolls sideways inside it. */}
                <div class="site-table-room" role="group" aria-label="The table of crawlers" tabindex="0">
                  <table class="site-table">
                    <caption class="map-unseen">The crawlers of AI companies, by what each is for</caption>
                    <thead>
                      <tr>
                        <th scope="col">Crawler</th>
                        <th scope="col">robots.txt</th>
                        <th scope="col">The server answers</th>
                        <th scope="col">How it stands</th>
                      </tr>
                    </thead>
                    <For each={crawlerGroups(found())}>
                      {(group) => (
                        <tbody>
                          <tr class="site-group">
                            <th scope="rowgroup" colspan="4">
                              {group.purpose.name} <span class="fine">{group.purpose.said}</span>
                            </th>
                          </tr>
                          <For each={group.crawlers}>
                            {(crawler) => (
                              <tr classList={{ bad: crawler.level === 'error' }}>
                                <th scope="row" title={crawler.what}>
                                  <span class="mono">{crawler.token}</span> <span class="fine">{crawler.by}</span>
                                </th>
                                <td>{crawlerRobots(crawler)}</td>
                                <td class="mono">{crawlerDoors(crawler)}</td>
                                <td>
                                  <Level level={crawler.level} fresh={crawler.against === 'new'} />{' '}
                                  <Marked text={crawler.text} />
                                  <Show when={crawler.against === 'new' && crawler.was}>
                                    <span class="fine ai-why">
                                      On the base: <Marked text={crawler.was!} />
                                    </span>
                                  </Show>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      )}
                    </For>
                  </table>
                </div>
              </section>

              <section aria-label="llms.txt" class="site-part">
                <h3 class="api-level">llms.txt</h3>
                <ul class="site-lines" aria-label="The files for models">
                  <For each={found().files}>{(file) => <li>{llmsLine(file)}</li>}</For>
                </ul>
                <Lines list={found().llms} label="How llms.txt stands" />
                <Show when={found().notAsked > 0}>
                  <p class="fine">
                    {found().notAsked === 1 ? 'One link' : `${found().notAsked} links`} of llms.txt{' '}
                    {found().notAsked === 1 ? 'was' : 'were'} not asked: other sites are asked only when you allow it
                    under Indexing, and at most 10 of them.
                  </p>
                </Show>
              </section>

              <For each={pageGroups(found())}>
                {(group) => (
                  <section aria-label={group.name} class="site-part">
                    <h3 class="api-level">
                      {group.name} <span class="fine mono">{found().path}</span>
                    </h3>
                    <Lines list={group.lines} label={group.name} />
                  </section>
                )}
              </For>

              <Show when={found().fixed.length > 0}>
                <section aria-label="Better with this task" class="site-part">
                  <h3 class="api-level">
                    Better with this task <span class="fine">{found().fixed.length}</span>
                  </h3>
                  <p class="fine">The base has these; the site of this task has not.</p>
                  <ul class="seo-list fixed" aria-label="Better with this task">
                    <For each={found().fixed}>
                      {(line) => (
                        <li>
                          <span class="tag" data-tone="good">
                            Fixed
                          </span>
                          <span class="seo-said">
                            <Marked text={line.text} />
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              </Show>

              <div class="api-send">
                <button type="button" class="btn small" onClick={() => show(found())}>
                  Show it to the agent
                </button>
                <button
                  type="button"
                  class="btn small ghost"
                  disabled={!standsOut(found())}
                  onClick={() => writeTask(found())}
                >
                  Write a task from this
                </button>
                <Show when={handed()}>
                  <span class="fine" role="status">
                    It goes along with your next message.
                  </span>
                </Show>
              </div>
              <KeepAiSearch taskId={props.taskId} result={found()} />
            </>
          )}
        </Show>

        <section aria-label="With a model" class="site-part">
          <h3 class="api-level">With a model</h3>
          <p class="fine">
            Everything above was read without a model. These two ask one: not the editor, but {props.agentName}, the
            agent of this task, in a message you see before it is sent.
          </p>
          <div class="api-send">
            <button
              type="button"
              class="btn small"
              disabled={!kept()?.service || props.ai.preparing() !== null}
              title="Writes a message that asks the agent to draft /llms.txt from the sitemap and the pages' headings"
              onClick={() => void props.ai.prepare('draft')}
            >
              {props.ai.preparing() === 'draft' ? 'Reading the site' : 'Draft llms.txt'}
            </button>
            <button
              type="button"
              class="btn small"
              disabled={!kept()?.service || props.ai.preparing() !== null}
              title="Writes a message that asks the agent to answer questions from the text of the page alone"
              onClick={() => void props.ai.prepare('question')}
            >
              {props.ai.preparing() === 'question' ? 'Reading the page' : 'Ask a model'}
            </button>
          </div>
          <Show when={props.ai.message()}>
            {(made) => (
              <div class="ai-message" role="group" aria-label={`${made().title}: the message to ${props.agentName}`}>
                <p class="notice" role="status">
                  {modelNote(props.agentName)}
                </p>
                <p class="fine">{made().said}</p>
                <label class="fine" for={`ai-message-${props.taskId}`}>
                  The message, which you can change before it goes
                </label>
                <textarea
                  id={`ai-message-${props.taskId}`}
                  class="git-message mono"
                  rows="12"
                  value={made().text}
                  onInput={(event) => props.ai.setMessage({ ...made(), text: event.currentTarget.value })}
                />
                <Show when={sendProblem()}>
                  <p class="banner danger flush" role="alert">
                    <span class="grow">{sendProblem()}</span>
                  </p>
                </Show>
                <div class="api-send">
                  <button
                    type="button"
                    class="btn small primary"
                    disabled={sending() || !props.canAsk || made().text.trim() === ''}
                    title={props.canAsk ? undefined : `${props.agentName} is working. Send it when its turn ends.`}
                    onClick={() => void send(made().text)}
                  >
                    Send to {props.agentName}
                  </button>
                  <button type="button" class="btn small ghost" onClick={() => props.ai.setMessage(null)}>
                    Do not send
                  </button>
                </div>
              </div>
            )}
          </Show>
        </section>

        <details class="seo-kept" open={kept() !== null && !kept()!.service}>
          <summary>What is looked at</summary>
          <div class="seo-fields">
            <label for={`ai-service-${props.taskId}`}>The service of this task that serves the site</label>
            <input
              id={`ai-service-${props.taskId}`}
              class="field mono"
              type="text"
              spellcheck={false}
              placeholder={
                kept()?.serviceFrom === 'preview'
                  ? `${kept()!.service}, as the Preview has it`
                  : kept()?.serviceFrom === 'run'
                    ? `${kept()!.service}, as Run started it`
                    : 'localhost:3000'
              }
              value={kept()?.serviceFrom === 'here' ? kept()!.service : ''}
              onChange={(event) => void props.ai.keep({ service: event.currentTarget.value.trim() })}
            />
            <label for={`ai-path-${props.taskId}`}>The page that is gone through rule by rule</label>
            <input
              id={`ai-path-${props.taskId}`}
              class="field mono"
              type="text"
              spellcheck={false}
              placeholder="/"
              value={kept()?.path === '/' ? '' : (kept()?.path ?? '')}
              onChange={(event) => void props.ai.keep({ path: event.currentTarget.value.trim() })}
            />
          </div>
          <p class="fine">
            The crawlers are asked for under their names at the first page of the site and at this page; when this is
            the first page, at the first page it links to. Which crawlers are known, and what each is for, is a list
            kept with the editor that is brought up to date with it.
          </p>
        </details>
      </section>
      <props.ai.Frame />
    </>
  );
}
