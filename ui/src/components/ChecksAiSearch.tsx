import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import {
  aiAsides,
  aiBaseLine,
  aiFixPrompt,
  aiForAgent,
  aiMarks,
  aiPassing,
  aiStanding,
  aiTitle,
  crawlerDoors,
  crawlerGroups,
  crawlerPieces,
  crawlerRobots,
  crawlerTrouble,
  fixCount,
  llmsLine,
  llmsStanding,
  modelNote,
  pageGroups,
  pageWords,
  pieceOf,
  placeLabel,
  placeOpens,
  placeShort,
  readAiKept,
  readAiSearch,
  readerPieces,
  splitSaid,
  taskFromAi,
  toldOf,
  whoGets,
  type AiKept,
  type AiLevel,
  type AiLine,
  type AiMark,
  type AiNote,
  type AiPassage,
  type AiPiece,
  type AiResult,
} from '../core/aisearch';
import { sinceWords } from '../core/api';
import { core } from '../core/client';
import { remember } from '../core/kept';
import { sourcePath } from '../core/preview';
import { addShown } from '../core/previewState';
import type { SeoPlace } from '../core/seo';
import { createPageTalk } from '../core/standing';
import { sendPrompt } from '../core/store';
import { openInEditor } from '../core/work';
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

  /**
   * The page as it stands after its scripts ran, with where its elements were written as the page
   * script knows it, or `null` when it could not be shown here.
   */
  const standing = async (path: string): Promise<{ html: string; places: SeoPlace[] } | null> => {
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
      return stands?.html ? { html: stands.html, places: stands.places } : null;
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
      const shown = now.service ? await standing(now.path) : null;
      if (mine !== run || gone) return;
      // The core is told which page was shown: the page it reads and the page handed over are then one.
      const answer = await core.request('aisearch.check', { taskId, path: now.path, shown });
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

/** Opens a place in the editor of the task, at its line. */
function openPlace(taskId: string, cwd: string, place: SeoPlace) {
  const path = sourcePath(place.file, cwd);
  go(taskHref(taskId, 'code'));
  setTimeout(() => openInEditor(taskId, path, place.line ?? undefined, place.column ?? undefined), 0);
}

/** A place as a button that opens it: only where the place is exact, and in the task's folder. */
function OpenPlace(props: { place: SeoPlace | null; taskId: string; cwd: string }): JSX.Element {
  return (
    <Show when={props.place && placeOpens(props.place, props.cwd) ? props.place : null}>
      {(place) => (
        <button
          type="button"
          class="btn tiny ai-open"
          title={`Opens ${placeLabel(place(), props.cwd)} in the editor`}
          onClick={() => openPlace(props.taskId, props.cwd, place())}
        >
          Open <span class="mono">{placeShort(place(), props.cwd)}</span>
        </button>
      )}
    </Show>
  );
}

/** Lines of the block: how each thing stands, and under it why that matters. */
function Lines(props: { list: AiLine[]; label: string; taskId: string; cwd: string }): JSX.Element {
  return (
    <ul class="ai-lines" aria-label={props.label}>
      <For each={props.list}>
        {(line) => (
          <li classList={{ error: line.level === 'error', good: line.level === 'good' }}>
            <Level level={line.level} fresh={line.against === 'new'} />
            <span class="seo-said">
              <Marked text={line.text} />
              <span class="fine ai-why">{line.why}</span>
              <OpenPlace place={line.place} taskId={props.taskId} cwd={props.cwd} />
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

/** The number a mark carries, on the page and in the list beside it. */
function Pin(props: { n: number; level: AiLevel }): JSX.Element {
  return (
    <span class="ai-pin" data-level={props.level} aria-hidden="true">
      {props.n}
    </span>
  );
}

/** One passage of the page, set as what it is: a heading, an item of a list, a cell, a paragraph. */
function PassageText(props: { passage: AiPassage }): JSX.Element {
  const kind = () => {
    const { tag, level } = props.passage;
    if (level !== null) return 'heading';
    if (tag === 'li' || tag === 'dt' || tag === 'dd') return 'item';
    if (tag === 'td' || tag === 'th') return 'cell';
    return 'text';
  };
  return (
    <p
      class="ai-pg"
      data-kind={kind()}
      data-level={props.passage.level ?? undefined}
      data-head={props.passage.tag === 'th' ? '' : undefined}
      classList={{ around: props.passage.around }}
    >
      <Show when={props.passage.level !== null}>
        <span class="sr-only">Heading {props.passage.level}: </span>
      </Show>
      {props.passage.text}
    </p>
  );
}

/** Pieces of the page that are shown together: a question with the answer under it. */
type Box = { pieces: AiPiece[]; notes: AiNote[] };

function boxesOf(pieces: AiPiece[]): Box[] {
  const boxes: Box[] = [];
  for (let at = 0; at < pieces.length; at += 1) {
    const piece = pieces[at];
    if (piece.kind === 'late') {
      boxes.push({ pieces: [piece], notes: [] });
      continue;
    }
    const next = pieces[at + 1];
    const late = (one: AiPiece | undefined) =>
      one?.kind === 'passage' && one.passage.notes.some((note) => note.kind === 'ai.text');
    if (late(piece)) {
      // What a script built stands together, as the reader meets it.
      const run: AiPiece[] = [piece];
      while (late(pieces[at + 1])) run.push(pieces[(at += 1)]);
      boxes.push({ pieces: run, notes: run.flatMap((one) => (one.kind === 'passage' ? one.passage.notes : [])) });
    } else if (piece.passage.notes.some((note) => note.span > 1) && next?.kind === 'passage') {
      boxes.push({ pieces: [piece, next], notes: [...piece.passage.notes, ...next.passage.notes] });
      at += 1;
    } else {
      boxes.push({ pieces: [piece], notes: piece.passage.notes });
    }
  }
  return boxes;
}

/** The page passage by passage, the passages the lines are about marked and numbered. */
function Paper(props: {
  pieces: AiPiece[];
  marks: AiMark[];
  cut: boolean;
  ref: (element: HTMLDivElement) => void;
  label: string;
}): JSX.Element {
  const boxes = createMemo(() => boxesOf(props.pieces));
  const numbers = (box: Box) => props.marks.filter((mark) => box.pieces.some((piece) => pieceOf(piece, mark.line)));
  return (
    // It scrolls by itself, so the keyboard reaches it too.
    <div class="ai-paper" ref={props.ref} role="group" aria-label={props.label} tabindex="0">
      <For each={boxes()}>
        {(box) => {
          const late = box.pieces[0].kind === 'late' ? box.pieces[0] : null;
          const marked = numbers(box);
          const worst = marked.find((one) => one.line.level === 'error') ?? marked[0];
          const said = box.notes.find((note) =>
            marked.some((one) => one.line.kind === note.kind && one.line.level === note.level),
          );
          // What passes is shaded only for an answer under its question; text built in the browser
          // that no line warns of is still told apart, quietly.
          const good = box.notes.find((note) => note.level === 'good' && note.kind === 'quote.answers');
          const quiet = marked.length === 0 && !good ? box.notes.find((note) => note.kind === 'ai.text') : undefined;
          return (
            <Show
              when={!late}
              fallback={
                <div
                  class="ai-box late"
                  role="group"
                  aria-label={markedAs(marked, 'not in the HTML, built in the browser')}
                  data-marks={marked.map((one) => one.n).join(' ')}
                >
                  <span class="ai-pins">
                    <For each={marked}>{(one) => <Pin n={one.n} level={one.line.level} />}</For>
                  </span>
                  <span class="ai-late-lines" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span class="ai-late-said">
                    <span class="ai-late-title">Not in the HTML: built in the browser</span>
                    <span class="ai-late-what">
                      {late!.kind === 'late' ? lateWords(late!.passages, late!.words) : ''}
                    </span>
                  </span>
                </div>
              }
            >
              <div
                class="ai-box"
                classList={{ marked: marked.length > 0, good: marked.length === 0 && !!good, quiet: !!quiet }}
                role={marked.length > 0 || good || quiet ? 'group' : undefined}
                aria-label={
                  marked.length > 0 ? markedAs(marked, said?.said ?? '') : (good?.said ?? quiet?.said ?? undefined)
                }
                data-level={worst?.line.level}
                data-marks={marked.map((one) => one.n).join(' ') || undefined}
              >
                <Show when={marked.length > 0}>
                  <span class="ai-pins">
                    <For each={marked}>{(one) => <Pin n={one.n} level={one.line.level} />}</For>
                  </span>
                </Show>
                <Show when={(marked.length > 0 ? said : (good ?? quiet))?.said}>
                  {(label) => <span class="ai-box-said">{label()}</span>}
                </Show>
                <For each={box.pieces}>
                  {(piece) => (
                    <Show when={piece.kind === 'passage' ? piece.passage : null}>
                      {(one) => <PassageText passage={one()} />}
                    </Show>
                  )}
                </For>
              </div>
            </Show>
          );
        }}
      </For>
      <Show when={props.pieces.length === 0}>
        <p class="ai-pg" data-kind="none">
          The HTML has no text a reader would see.
        </p>
      </Show>
      <Show when={props.cut}>
        <p class="ai-pg" data-kind="none">
          The rest of the page is not shown here: it is longer than is handed over.
        </p>
      </Show>
    </div>
  );
}

/** What a marked box is called: "Marked 3 and 4: no short answer: 202 words under it". */
function markedAs(marks: AiMark[], said: string): string {
  if (marks.length === 0) return said.charAt(0).toUpperCase() + said.slice(1);
  const numbers = marks.map((one) => String(one.n));
  const named =
    numbers.length <= 1 ? (numbers[0] ?? '') : `${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
  return said ? `Marked ${named}: ${said}` : `Marked ${named}`;
}

/** What stands for the text built in the browser: its first heading or words, how many passages, how many words. */
function lateWords(passages: AiPassage[], words: number): string {
  const first = passages.find((one) => one.level !== null) ?? passages[0];
  const name = first.text.length > 60 ? `${first.text.slice(0, 60)}…` : first.text;
  const more = passages.length === 1 ? 'one passage' : `${passages.length} passages`;
  return `${name} · ${more} · ${words === 1 ? '1 word' : `${words} words`}`;
}

/**
 * The block "AI search", as the page a crawler gets: the text of the page as its server sends it,
 * the passages the findings are about marked and numbered, and beside it what stands in the way.
 * Who gets the page, llms.txt and every rule stay one press away.
 */
export function AiSearchPanel(props: {
  ai: AiSearch;
  taskId: string;
  /** What the task's agent is called, and whether it can be sent a message now. */
  agentName: string;
  canAsk: boolean;
  cwd: string;
}): JSX.Element {
  const kept = () => props.ai.kept();
  const result = () => kept()?.result ?? null;
  const [view, setView] = createSignal<'crawler' | 'reader'>('crawler');
  const [crawlersOpen, setCrawlersOpen] = createSignal(false);
  const [rulesOpen, setRulesOpen] = createSignal(false);
  const [handed, setHanded] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [sendProblem, setSendProblem] = createSignal<string | null>(null);
  const [fixSent, setFixSent] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  const ticking = setInterval(() => setNow(Date.now()), 30_000);
  onCleanup(() => clearInterval(ticking));
  let keptBox: HTMLDetailsElement | undefined;
  let pathField: HTMLInputElement | undefined;
  let paper: HTMLDivElement | undefined;
  let crawlersBox: HTMLElement | undefined;
  let rulesBox: HTMLElement | undefined;

  // A look whose page was not shown has no reader's view: the crawler's is shown.
  createEffect(() => {
    if (!result()?.text?.shown) setView('crawler');
  });

  const marks = createMemo(() => {
    const found = result();
    return found ? aiMarks(found) : [];
  });
  const pieces = createMemo(() => {
    const text = result()?.text;
    if (!text) return [];
    return view() === 'reader' ? readerPieces(text) : crawlerPieces(text);
  });

  const show = (found: AiResult) => {
    const made = aiForAgent(found, props.cwd);
    addShown(props.taskId, made.title, made.text);
    setHanded(true);
  };
  const writeTask = (found: AiResult) => {
    remember(TASK_DRAFT, { ...taskFromAi(found, props.cwd), taskId: props.taskId, what: 'found' });
    location.hash = '#/';
  };
  const send = async (text: string, after: () => void) => {
    if (sending()) return;
    setSending(true);
    setSendProblem(null);
    try {
      await sendPrompt(props.taskId, text);
      after();
    } catch (error) {
      setSendProblem(said(error));
    } finally {
      setSending(false);
    }
  };
  /** Opens what is looked at, and puts the caret in the page's field. */
  const openKept = () => {
    if (!keptBox) return;
    keptBox.open = true;
    keptBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    pathField?.focus();
  };
  /** Brings a mark into sight on the page, and lights it for a moment. Only the page scrolls, not the list beside it. */
  const showOnPage = (n: number) => {
    const box = paper?.querySelector<HTMLElement>(`[data-marks~="${n}"]`);
    if (!paper || !box) return;
    paper.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const top = box.offsetTop - (paper.clientHeight - box.offsetHeight) / 2;
    paper.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    box.classList.remove('lit');
    void box.offsetWidth;
    box.classList.add('lit');
  };
  const onPage = (line: AiLine) =>
    !!toldOf(result()?.text ?? null, line) || pieces().some((piece) => pieceOf(piece, line));
  const toggle = (open: boolean, set: (open: boolean) => void, box: () => HTMLElement | undefined) => {
    set(!open);
    if (!open) setTimeout(() => box()?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 0);
  };

  return (
    <>
      <div class="diff-head ai-head">
        <h2>AI search</h2>
        <Show when={result()?.text}>
          {(text) => (
            <div class="ai-switch" role="group" aria-label="Show the page">
              <button type="button" aria-pressed={view() === 'crawler'} onClick={() => setView('crawler')}>
                As a crawler gets it
              </button>
              <button
                type="button"
                aria-pressed={view() === 'reader'}
                disabled={!text().shown}
                title={
                  text().shown ? undefined : 'The page could not be shown here as it stands after its scripts ran.'
                }
                onClick={() => setView('reader')}
              >
                As a reader sees it
              </button>
            </div>
          )}
        </Show>
        <span class="grow" />
        <Show when={result()?.site ?? kept()?.service}>
          {(site) => <span class="mono fine ai-site">{site()}</span>}
        </Show>
        <Show when={kept()}>
          <button
            type="button"
            class="btn tiny ai-path"
            aria-label={`${result()?.path ?? kept()?.path ?? '/'}: change the page and the service that are looked at`}
            onClick={openKept}
          >
            <span class="mono">{result()?.path ?? kept()?.path ?? '/'}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 6l4 4 4-4" />
            </svg>
          </button>
        </Show>
        <Show when={result()}>{(found) => <span class="fine">{sinceWords(found().at, now())}</span>}</Show>
        <button
          type="button"
          class="btn small"
          disabled={!kept() || props.ai.looking()}
          onClick={() => void props.ai.look()}
        >
          {props.ai.looking() ? 'Looking' : result() ? 'Look again' : 'Look at the site'}
        </button>
      </div>
      <section class="diff-body check-detail site-check ai-c" aria-label="AI search">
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
                  {props.ai.preparing() === 'question' ? 'Reading the page' : 'Ask a model what it would quote'}
                </button>
              </div>
              <ModelMessage ai={props.ai} agentName={props.agentName} canAsk={props.canAsk} taskId={props.taskId} />
            </Show>
          }
        >
          {(found) => {
            const text = () => found().text;
            const who = () => whoGets(found());
            const passing = () => aiPassing(found());
            const llms = () => llmsStanding(found());
            const fix = () => fixCount(found());
            return (
              <>
                <div class="ai-grid">
                  <section
                    class="ai-page"
                    aria-label={view() === 'reader' ? 'The page as a reader sees it' : 'The page as a crawler gets it'}
                  >
                    <div class="ai-page-bar">
                      <span class="fine">{pageWords(text(), view())}</span>
                      <For each={text()?.told ?? []}>
                        {(told) => {
                          const mark = () =>
                            marks().find((one) => one.line.kind === told.kind && one.line.subject === told.subject);
                          return (
                            <span class="ai-chip" data-marks={mark()?.n}>
                              <Show when={mark()}>{(one) => <Pin n={one().n} level={one().line.level} />}</Show>
                              {told.subject === 'header' ? 'header' : 'head'}:{' '}
                              <span class="mono">
                                {told.subject === 'meta' || told.subject === 'header'
                                  ? told.said
                                  : `${told.subject} ${told.said}`}
                              </span>
                            </span>
                          );
                        }}
                      </For>
                      <span class="grow" />
                      <button
                        type="button"
                        class="btn tiny"
                        disabled={!kept()?.service || props.ai.preparing() !== null}
                        title="Writes a message that asks the agent to answer questions from the text of the page alone"
                        onClick={() => void props.ai.prepare('question')}
                      >
                        {props.ai.preparing() === 'question' ? 'Reading the page' : 'Ask a model what it would quote'}
                      </button>
                    </div>
                    <Show
                      when={text()}
                      fallback={
                        <div class="ai-paper">
                          <p class="ai-pg" data-kind="none">
                            <Show
                              when={found().page.find((line) => line.kind === 'ai.page')}
                              fallback="This look was made by an older editor, which did not keep the page's text. Look again to see it."
                            >
                              {(line) => <Marked text={line().text} />}
                            </Show>
                          </p>
                        </div>
                      }
                    >
                      {(read) => (
                        <Paper
                          pieces={pieces()}
                          marks={marks()}
                          cut={read().cut}
                          ref={(element) => (paper = element)}
                          label={view() === 'reader' ? 'The text after its scripts ran' : 'The text in the HTML'}
                        />
                      )}
                    </Show>
                  </section>

                  <aside class="ai-rail" aria-label="What stands in the way">
                    <div class="ai-rail-head">
                      <h3 class="ai-title">{aiTitle(found())}</h3>
                      <p class="fine" role="status" aria-label="Against the base">
                        {aiStanding(found())}
                      </p>
                      <Show when={found().base.state === 'silent' || found().base.state === 'refused'}>
                        <p class="fine">{found().base.note}</p>
                      </Show>
                    </div>

                    <section class="ai-part" aria-labelledby={`ai-marks-${props.taskId}`}>
                      <h4 class="checks-kicker" id={`ai-marks-${props.taskId}`}>
                        On this page{' '}
                        <span>· {marks().length === 0 ? 'nothing marked' : `${marks().length} marked`}</span>
                      </h4>
                      <ol class="ai-marks" aria-label="Marked on this page">
                        <For each={marks()}>
                          {(mark) => {
                            const parts = () => splitSaid(mark.line.text);
                            return (
                              <li data-level={mark.line.level}>
                                <Pin n={mark.n} level={mark.line.level} />
                                <div class="ai-mark-body">
                                  <span class="ai-mark-said">
                                    <Marked text={parts()[0]} />
                                  </span>
                                  <Show when={parts()[1] || mark.line.against === 'new'}>
                                    <span class="fine">
                                      <Show when={mark.line.against === 'new'}>
                                        <span class="ai-new">new</span>
                                        <Show when={parts()[1]}> · </Show>
                                      </Show>
                                      <Marked text={parts()[1]} />
                                    </span>
                                  </Show>
                                  <Show
                                    when={
                                      onPage(mark.line) || (mark.line.place && placeOpens(mark.line.place, props.cwd))
                                    }
                                  >
                                    <span class="ai-mark-acts">
                                      <Show when={onPage(mark.line)}>
                                        <button type="button" class="btn tiny ghost" onClick={() => showOnPage(mark.n)}>
                                          Show on the page
                                        </button>
                                      </Show>
                                      <OpenPlace place={mark.line.place} taskId={props.taskId} cwd={props.cwd} />
                                    </span>
                                  </Show>
                                </div>
                              </li>
                            );
                          }}
                        </For>
                      </ol>
                      <Show when={aiAsides(found()).length > 0}>
                        <h4 class="checks-kicker ai-asides-head">
                          Worth knowing <span>· nothing to fix by itself</span>
                        </h4>
                        <ul class="ai-asides" aria-label="Worth knowing">
                          <For each={aiAsides(found())}>
                            {(line) => (
                              <li>
                                <Marked text={line.text} />
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </section>

                    <section class="ai-part" aria-labelledby={`ai-passing-${props.taskId}`}>
                      <h4 class="checks-kicker" id={`ai-passing-${props.taskId}`}>
                        As they should be{' '}
                        <span>
                          · {passing().names.length} of {passing().of} rules
                        </span>
                      </h4>
                      <ul class="ai-chips" aria-label="Rules the page passes">
                        <For each={passing().names}>
                          {(name) => (
                            <li class="ai-chip">
                              <span class="ai-tick" aria-hidden="true">
                                ✓
                              </span>
                              {name}
                            </li>
                          )}
                        </For>
                        <li>
                          <button
                            type="button"
                            class="btn tiny ghost"
                            aria-expanded={rulesOpen()}
                            onClick={() => toggle(rulesOpen(), setRulesOpen, () => rulesBox)}
                          >
                            {rulesOpen() ? 'Hide the rules' : `All ${passing().of} rules`}
                          </button>
                        </li>
                      </ul>
                    </section>

                    <section
                      class="ai-who"
                      classList={{ bad: who().turnedAway.length > 0 }}
                      aria-labelledby={`ai-who-${props.taskId}`}
                    >
                      <div class="ai-who-head">
                        <h4 class="checks-kicker" id={`ai-who-${props.taskId}`}>
                          Who gets this page <span>· {found().crawlers.length} crawlers</span>
                        </h4>
                        <span class="grow" />
                        <button
                          type="button"
                          class="btn tiny ghost"
                          aria-expanded={crawlersOpen()}
                          onClick={() => toggle(crawlersOpen(), setCrawlersOpen, () => crawlersBox)}
                        >
                          {crawlersOpen() ? 'Hide the crawlers' : `All ${found().crawlers.length}`}
                        </button>
                      </div>
                      <ul class="ai-who-trouble" aria-label="Crawlers that stand out">
                        <For each={who().trouble}>
                          {(crawler) => (
                            <li data-level={crawler.level}>
                              <span class="ai-dot" aria-hidden="true">
                                !
                              </span>
                              <span class="ai-mark-body">
                                <span class="ai-mark-said">{crawlerTrouble(crawler)}</span>
                                <span class="fine">
                                  {crawler.by} · robots.txt lets it in
                                  <Show when={crawler.against === 'before'}> · on the base too</Show>
                                  <Show when={crawler.against === 'new'}>
                                    {' '}
                                    · <span class="ai-new">new</span>
                                  </Show>
                                </span>
                              </span>
                            </li>
                          )}
                        </For>
                      </ul>
                      <div class="ai-who-sum">
                        <span
                          class="ai-who-bar"
                          role="img"
                          aria-label={`${who().read.length} read it, ${who().closed.length} closed by robots.txt, ${who().turnedAway.length} turned away`}
                        >
                          <span data-heap="read" style={{ flex: who().read.length }} />
                          <span data-heap="closed" style={{ flex: who().closed.length }} />
                          <span data-heap="away" style={{ flex: who().turnedAway.length }} />
                        </span>
                        <span class="fine">
                          {who().read.length} read it
                          <Show when={who().closed.length > 0}>
                            {' '}
                            · {who().closed.length} closed by robots.txt:{' '}
                            <For each={who().closed}>
                              {(crawler, at) => (
                                <>
                                  <span class="mono">{crawler.token}</span>
                                  <Show when={crawler.against === 'new'}>
                                    {' '}
                                    <span class="ai-new">new</span>
                                  </Show>
                                  {at() < who().closed.length - 1 ? ', ' : ''}
                                </>
                              )}
                            </For>
                          </Show>
                          <Show when={who().turnedAway.length > 0}> · {who().turnedAway.length} turned away</Show>
                        </span>
                      </div>
                    </section>

                    <div class="ai-fold">
                      <details>
                        <summary>
                          <span class="ai-dot" data-level={llms().level} aria-hidden="true">
                            {llms().level === 'good' ? '✓' : llms().level === 'note' ? '–' : '!'}
                          </span>
                          <span class="ai-fold-name">llms.txt</span>
                          <span class="fine">{llms().said}</span>
                          <Show when={llms().fresh}>
                            <span class="ai-new">new</span>
                          </Show>
                        </summary>
                        <section aria-label="llms.txt" class="site-part ai-fold-body">
                          <ul class="site-lines" aria-label="The files for models">
                            <For each={found().files}>{(file) => <li>{llmsLine(file)}</li>}</For>
                          </ul>
                          <Lines
                            list={found().llms}
                            label="How llms.txt stands"
                            taskId={props.taskId}
                            cwd={props.cwd}
                          />
                          <Show when={found().notAsked > 0}>
                            <p class="fine">
                              {found().notAsked === 1 ? 'One link' : `${found().notAsked} links`} of llms.txt{' '}
                              {found().notAsked === 1 ? 'was' : 'were'} not asked: other sites are asked only when you
                              allow it under Indexing, and at most 10 of them.
                            </p>
                          </Show>
                        </section>
                      </details>
                      <button
                        type="button"
                        class="btn tiny ai-fold-act"
                        disabled={!kept()?.service || props.ai.preparing() !== null}
                        title="Writes a message that asks the agent to draft /llms.txt from the sitemap and the pages' headings"
                        onClick={() => void props.ai.prepare('draft')}
                      >
                        {props.ai.preparing() === 'draft' ? 'Reading the site' : 'Draft llms.txt'}
                      </button>
                    </div>

                    <Show when={found().fixed.length > 0}>
                      <div class="ai-fold">
                        <details>
                          <summary>
                            <span class="ai-dot" data-level="good" aria-hidden="true">
                              ✓
                            </span>
                            <span class="ai-fold-name">Better with this task</span>
                            <span class="fine">{found().fixed.length} fixed</span>
                          </summary>
                          <section aria-label="Better with this task" class="site-part ai-fold-body">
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
                        </details>
                      </div>
                    </Show>

                    <div class="ai-acts">
                      <button
                        type="button"
                        class="btn small primary"
                        disabled={fix() === 0 || !props.canAsk || sending()}
                        title={
                          props.canAsk
                            ? `${props.agentName}, the agent of this task, gets every error and warning, with the file and line where one is known`
                            : `${props.agentName} is working. Ask when its turn ends.`
                        }
                        onClick={() => void send(aiFixPrompt(found(), props.cwd), () => setFixSent(true))}
                      >
                        Ask agent to fix all {fix()}
                      </button>
                      <button type="button" class="btn small" onClick={() => show(found())}>
                        Show it to the agent
                      </button>
                      <button type="button" class="btn small" disabled={fix() === 0} onClick={() => writeTask(found())}>
                        Write a task from this
                      </button>
                    </div>
                    <Show when={handed() || fixSent()}>
                      <p class="fine" role="status">
                        {fixSent() ? `Sent to ${props.agentName}.` : 'It goes along with your next message.'}
                      </p>
                    </Show>
                    <Show when={sendProblem() && !props.ai.message()}>
                      <p class="banner danger flush" role="alert">
                        <span class="grow">{sendProblem()}</span>
                      </p>
                    </Show>
                    <KeepAiSearch taskId={props.taskId} result={found()} />
                    <ModelMessage
                      ai={props.ai}
                      agentName={props.agentName}
                      canAsk={props.canAsk}
                      taskId={props.taskId}
                    />
                  </aside>
                </div>

                <Show when={rulesOpen()}>
                  <section class="ai-more" aria-label="Every rule" ref={(element) => (rulesBox = element)}>
                    <For each={pageGroups(found())}>
                      {(group) => (
                        <section aria-label={group.name} class="site-part">
                          <h3 class="api-level">
                            {group.name} <span class="fine mono">{found().path}</span>
                          </h3>
                          <Lines list={group.lines} label={group.name} taskId={props.taskId} cwd={props.cwd} />
                        </section>
                      )}
                    </For>
                  </section>
                </Show>

                <Show when={crawlersOpen()}>
                  <section aria-label="Crawlers" class="site-part ai-more" ref={(element) => (crawlersBox = element)}>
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
                                      <OpenPlace place={crawler.place} taskId={props.taskId} cwd={props.cwd} />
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
                </Show>
              </>
            );
          }}
        </Show>

        <details class="seo-kept" ref={(element) => (keptBox = element)} open={kept() !== null && !kept()!.service}>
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
              ref={(element) => (pathField = element)}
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
          <Show when={result()?.base.state === 'none' ? result() : null}>
            {(found) => <p class="fine">{aiBaseLine(found())}</p>}
          </Show>
        </details>
      </section>
      <props.ai.Frame />
    </>
  );
}

/**
 * A message for the task's agent that asks a model: shown with what it costs before it is sent,
 * and sent only when the user says so.
 */
function ModelMessage(props: { ai: AiSearch; agentName: string; canAsk: boolean; taskId: string }): JSX.Element {
  const [sending, setSending] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const send = async (text: string) => {
    if (sending()) return;
    setSending(true);
    setProblem(null);
    try {
      await sendPrompt(props.taskId, text);
      props.ai.setMessage(null);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setSending(false);
    }
  };
  return (
    <Show when={props.ai.message()}>
      {(made) => (
        <section class="site-part ai-message" aria-label="With a model">
          <h4 class="checks-kicker">
            With a model <span>· {made().title}</span>
          </h4>
          <p class="fine">
            Everything in this block was read without a model. This asks one: not the editor, but {props.agentName}, the
            agent of this task, in a message you see before it is sent.
          </p>
          <div role="group" aria-label={`${made().title}: the message to ${props.agentName}`} class="ai-message">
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
            <Show when={problem()}>
              <p class="banner danger flush" role="alert">
                <span class="grow">{problem()}</span>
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
        </section>
      )}
    </Show>
  );
}
