import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import {
  askHolds,
  askTimes,
  EMAIL_WIDTHS,
  emailDangers,
  emailFolder,
  emailForAgent,
  emailName,
  emailOnShow,
  emailPage,
  emailShown,
  frameHeightFor,
  framesScale,
  givenWords,
  noteOnShow,
  readEmail,
  readEmailList,
  weightWords,
  type Email,
  type EmailHow,
  type EmailList,
} from '../core/emails';
import { createKept } from '../core/kept';
import { sizeOf } from '../core/sizes';
import { openInEditor } from '../core/work';
import { Grip } from './Grip';
import { handToAgent } from './handToAgent';
import { Marked, SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** The room between two frames, in pixels. */
const FRAME_GAP = 14;

/**
 * The Preview of the emails of a project. An email is a page nobody opens in
 * a browser: it is read in a mail client, in a narrow column, often in the
 * dark and often with its pictures held back. So a template is shown the way
 * it is written, at the widths mail is read at, in light or in dark, with or
 * without its pictures, and beside it stands what mail clients are known to
 * do to a message like it. The widths stand side by side, drawn down to one
 * scale so that all of them fit. The file of the template is one press away in
 * the code, and "Ask agent to change it" opens the conversation with the
 * template and what is said of it going along with the next message.
 *
 * A template says where something is filled in when the message is sent.
 * The user gives values for those places, and the message is shown with them
 * put in, inside its layout, the way a reader gets it; the template as it is
 * written stays one press away. The values are kept by the core, for the
 * project.
 *
 * A frame is given the page as text and runs nothing in it, as a mail client
 * runs nothing: a script in a template does not run here either. The theme is
 * therefore not asked of the page but written into its text (see
 * `emailInTheme`). Nothing is sent and no mail client is asked.
 */
export function EmailsView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [list, setList] = createKept<EmailList | null>(`task:${taskId}:emails.list`, null);
  const [picked, setPicked] = createKept<string | null>(`task:${taskId}:emails.picked`, null);
  const [email, setEmail] = createKept<Email | null>(`task:${taskId}:emails.one`, null);
  const [theme, setTheme] = createKept<'light' | 'dark'>(`task:${taskId}:emails.theme`, 'light');
  const [pictures, setPictures] = createKept(`task:${taskId}:emails.pictures`, true);
  const [how, setHow] = createKept<EmailHow>(`task:${taskId}:emails.how`, 'filled');
  const [widths, setWidths] = createKept<number[]>(
    `task:${taskId}:emails.widths`,
    EMAIL_WIDTHS.map((one) => one.width),
  );
  const [problem, setProblem] = createSignal<string | null>(null);
  const [asked, setAsked] = createSignal<string | null>(null);
  /** The note whose places in the template are on show, by its kind. */
  const [pickedNote, setPickedNote] = createSignal<string | null>(null);
  /** How high the page in each frame turned out to be, by its width. */
  const [heights, setHeights] = createSignal<Record<number, number>>({});
  let gone = false;

  const onShow = () => emailOnShow(list(), picked());

  /** Reads the template that is on show. An answer for one that is no longer on show is dropped. */
  const read = async () => {
    const path = onShow();
    if (!path) {
      setEmail(null);
      return;
    }
    try {
      const one = readEmail(await core.request('emails.get', { taskId, path }));
      if (gone || onShow() !== path) return;
      setEmail(one);
      setProblem(null);
    } catch (error) {
      if (gone || onShow() !== path) return;
      setEmail(null);
      setProblem(said(error));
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
      setList(readEmailList(await core.request('emails.list', { taskId })));
      await read();
    } catch (error) {
      if (!gone) setProblem(said(error));
    } finally {
      reading = false;
      if (again && !gone) {
        again = false;
        void load();
      }
    }
  };

  onMount(() => {
    void load();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // A template is a file of the task: it is read again when the task's files change.
      if (['files.changed', 'review.changed', 'git.changed'].includes(event.event)) {
        clearTimeout(soon);
        soon = setTimeout(() => void load(), SETTLE);
      }
    });
    onCleanup(() => {
      gone = true;
      stop();
      clearTimeout(soon);
    });
  });

  // Another template was picked: what is said of the one before is not left beside it.
  createEffect(
    on(
      onShow,
      (path, before) => {
        if (path === before) return;
        setAsked(null);
        setPickedNote(null);
        setHeights({});
        if (email()?.path !== path) setEmail(null);
        void read();
      },
      { defer: true },
    ),
  );

  const toggleWidth = (width: number) => {
    const now = widths();
    // The last one stays on: there is always a frame to look at.
    if (now.includes(width)) {
      if (now.length > 1) setWidths(now.filter((one) => one !== width));
    } else setWidths(EMAIL_WIDTHS.map((one) => one.width).filter((one) => one === width || now.includes(one)));
  };
  const shownWidths = () => EMAIL_WIDTHS.filter((one) => widths().includes(one.width));

  /**
   * The page in a frame has loaded, pictures and all: the frame is made as high as the page. A page
   * that is longer than its frame says so by how far it scrolls; one that is shorter by how high it
   * stands, which is how a frame that was too high comes down again.
   */
  const measure = (width: number, frame: HTMLIFrameElement) => {
    const page = frame.contentDocument?.documentElement;
    if (!page) return;
    const height = page.scrollHeight > page.clientHeight ? page.scrollHeight : page.offsetHeight;
    setHeights((before) => ({ ...before, [width]: frameHeightFor(height) }));
  };

  /** Keeps a value for a place of the templates, and reads the message again with it put in. */
  const give = async (key: string, value: string) => {
    try {
      await core.request('emails.value', { taskId, key, value });
      await read();
    } catch (error) {
      if (!gone) setProblem(said(error));
    }
  };
  const forget = async () => {
    try {
      await core.request('emails.forget', { taskId });
      await read();
    } catch (error) {
      if (!gone) setProblem(said(error));
    }
  };
  /** The places the user can give a value for, by name: a row stays where it is while its value changes. */
  const askKeys = () => email()?.filled?.asks.map((ask) => ask.key) ?? [];
  const askOf = (key: string) => email()?.filled?.asks.find((ask) => ask.key === key);

  /** Opens the file the email is made from, in the code: at a line of it, or at its top. */
  const openTemplate = (path: string, line = 1) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line), 0);
  };
  /** The conversation, with the template and what is said of it going along with the next message. */
  const ask = (one: Email) => {
    handToAgent(taskId, { files: [one.path], shown: emailForAgent(one) });
    setAsked(one.path);
  };
  const changeOf = (path: string) => list()?.templates.find((one) => one.path === path)?.change ?? null;

  /** How wide the row of frames is, so that all of them stand side by side at one scale. */
  const [room, setRoom] = createSignal(0);
  const watchRoom = (el: HTMLDivElement) => {
    // The frames are scaled one frame later: scaling them changes the height of the row being
    // watched, and a change to it in the same turn makes browsers report a loop.
    let waiting = 0;
    const seen = new ResizeObserver(() => {
      cancelAnimationFrame(waiting);
      waiting = requestAnimationFrame(() => setRoom(el.clientWidth));
    });
    seen.observe(el);
    onCleanup(() => {
      cancelAnimationFrame(waiting);
      seen.disconnect();
    });
  };
  const scale = () => framesScale(widths(), room(), FRAME_GAP);

  return (
    <div class="api emails">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={list()} fallback={<p class="bottom-note">Looking for the emails of this project</p>}>
        {(found) => (
          <Show
            when={found().templates.length > 0}
            fallback={
              <div class="center-note">
                <h2>No emails were found</h2>
                <p>
                  A template of an email is looked for by its file: HTML, or a file of a template language, in a place
                  whose name says mail (<code class="mono">emails/</code>,{' '}
                  <code class="mono">app/views/user_mailer/</code>, <code class="mono">password_reset_email.html</code>
                  ), and any MJML file.
                </p>
              </div>
            }
          >
            <div class="api-split">
              <nav class="api-list" aria-label="The emails of the project" style={{ flex: `0 0 ${sizeOf('list')}px` }}>
                <h2 class="emails-kicker">Emails · {found().templates.length + found().more}</h2>
                <Show when={found().note}>
                  <p class="fine api-none">{found().note}</p>
                </Show>
                <ul>
                  <For each={found().templates}>
                    {(one) => (
                      <li>
                        <button
                          type="button"
                          class="api-row"
                          aria-current={onShow() === one.path ? 'true' : undefined}
                          title={one.path}
                          onClick={() => setPicked(one.path)}
                        >
                          <span class="api-path mono">{emailName(one.path)}</span>
                          <span class="fine">{emailFolder(one.path)}</span>
                          <Show when={one.change}>
                            <span
                              class="tag"
                              classList={{ good: one.change === 'added', accent: one.change !== 'added' }}
                            >
                              {one.change === 'added' ? 'new' : 'changed'}
                            </span>
                          </Show>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
                <Show when={found().more > 0}>
                  <p class="fine api-none">And {found().more} more that are not listed.</p>
                </Show>
                <p class="fine emails-dark">
                  Dark is the message's own dark: what its styles say for a reader whose system is dark. A mail client
                  that darkens messages by itself is not imitated, and neither is the way one client or another draws a
                  table.
                </p>
              </nav>
              <Grip name="list" edge="right" label="Drag to make the list of emails wider or narrower" />
              <Show when={email()} fallback={<p class="bottom-note">Reading the template</p>}>
                {(one) => (
                  <section class="api-one emails-one" aria-label="Email">
                    <div class="emails-head">
                      <h2 class="api-title">
                        <button
                          type="button"
                          class="link-button mono"
                          title={`Open ${one().path} in the code`}
                          onClick={() => openTemplate(one().path)}
                        >
                          {one().path}
                        </button>
                        <Show when={changeOf(one().path)}>
                          {(change) => (
                            <span class="tag" classList={{ good: change() === 'added', accent: change() !== 'added' }}>
                              {change() === 'added' ? 'new in the task' : 'changed by the task'}
                            </span>
                          )}
                        </Show>
                      </h2>
                      <div class="emails-actions">
                        <button
                          type="button"
                          class="btn small"
                          title={`${one().path}, in the code`}
                          onClick={() => openTemplate(one().path)}
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            aria-hidden="true"
                          >
                            <path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5z" stroke-width="1.4" />
                            <path d="M9 1.5v4h4M6.5 8.5 5 10l1.5 1.5M9.5 8.5 11 10l-1.5 1.5" stroke-width="1.4" />
                          </svg>
                          Open the template
                        </button>
                        <button
                          type="button"
                          class="btn small primary"
                          title="Opens the conversation with the template and what is said of it going along with your next message"
                          onClick={() => ask(one())}
                        >
                          Ask agent to change it
                        </button>
                      </div>
                      <Show when={one().html !== null}>
                        <p class="fine emails-made">
                          shown {emailShown(one(), how()).filled ? 'with its values put in' : one().made} ·{' '}
                          {weightWords(one().bytes)}
                        </p>
                      </Show>
                      <Show when={emailShown(one(), how()).html}>
                        <div class="emails-toggles">
                          <label class="emails-switch">
                            <input
                              type="checkbox"
                              role="switch"
                              checked={theme() === 'dark'}
                              onChange={(event) => setTheme(event.currentTarget.checked ? 'dark' : 'light')}
                            />
                            Dark
                          </label>
                          <label class="emails-switch">
                            <input
                              type="checkbox"
                              role="switch"
                              checked={pictures()}
                              onChange={(event) => setPictures(event.currentTarget.checked)}
                            />
                            Pictures
                          </label>
                        </div>
                      </Show>
                    </div>
                    <Show when={asked() === one().path}>
                      <p class="fine" role="status">
                        The template and what is said of it go along with your next message. Say what to change.
                      </p>
                    </Show>
                    <Show
                      when={emailShown(one(), how()).html}
                      fallback={
                        <p class="notice" role="status">
                          {one().needs}
                        </p>
                      }
                    >
                      {(html) => (
                        <>
                          <Show when={one().filled}>
                            {(filled) => (
                              <section class="emails-values" aria-label="Values of the message">
                                <div class="emails-values-row">
                                  <h3 class="emails-kicker" title={givenWords(filled().asks)}>
                                    Values
                                  </h3>
                                  <Show
                                    when={filled().asks.length > 0}
                                    fallback={
                                      <p class="fine">This template has no place a value could be given for.</p>
                                    }
                                  >
                                    <ul class="emails-asks">
                                      <For each={askKeys()}>
                                        {(key) => (
                                          <Show when={askOf(key)}>
                                            {(ask) => (
                                              <li>
                                                <code class="mono api-name">{ask().written}</code>
                                                <Switch>
                                                  <Match when={ask().kind === 'yes'}>
                                                    <span
                                                      class="switcher"
                                                      role="group"
                                                      aria-label={`Whether ${key} holds`}
                                                    >
                                                      <button
                                                        type="button"
                                                        aria-pressed={askHolds(ask())}
                                                        onClick={() => void give(key, 'yes')}
                                                      >
                                                        Yes
                                                      </button>
                                                      <button
                                                        type="button"
                                                        aria-pressed={!askHolds(ask())}
                                                        onClick={() => void give(key, 'no')}
                                                      >
                                                        No
                                                      </button>
                                                    </span>
                                                  </Match>
                                                  <Match when={ask().kind === 'times'}>
                                                    <input
                                                      class="field narrow emails-times"
                                                      type="number"
                                                      min="0"
                                                      max="20"
                                                      value={askTimes(ask())}
                                                      aria-label={`How many times ${key} is gone through`}
                                                      onChange={(event) => void give(key, event.currentTarget.value)}
                                                    />
                                                  </Match>
                                                  <Match when={ask().kind === 'block'}>
                                                    <textarea
                                                      class="emails-block mono"
                                                      rows="2"
                                                      placeholder="HTML that stands in this block"
                                                      value={ask().value ?? ''}
                                                      aria-label={`What stands in the ${key}`}
                                                      onChange={(event) => void give(key, event.currentTarget.value)}
                                                    />
                                                  </Match>
                                                  <Match when={ask().kind === 'text'}>
                                                    <input
                                                      class="field narrow"
                                                      type="text"
                                                      placeholder="No value"
                                                      value={ask().value ?? ''}
                                                      aria-label={`Value of ${key}`}
                                                      onChange={(event) => void give(key, event.currentTarget.value)}
                                                    />
                                                  </Match>
                                                </Switch>
                                              </li>
                                            )}
                                          </Show>
                                        )}
                                      </For>
                                    </ul>
                                  </Show>
                                  <span class="grow" />
                                  <Show when={filled().asks.some((ask) => ask.value !== null)}>
                                    <button type="button" class="btn tiny ghost" onClick={() => void forget()}>
                                      Take all values away
                                    </button>
                                  </Show>
                                  <div class="switcher" role="group" aria-label="What the email is shown with">
                                    <button
                                      type="button"
                                      aria-pressed={how() === 'filled'}
                                      title="The message as a reader gets it: your values where the template fills something in"
                                      onClick={() => setHow('filled')}
                                    >
                                      Values put in
                                    </button>
                                    <button
                                      type="button"
                                      aria-pressed={how() === 'written'}
                                      title="The template as its file has it"
                                      onClick={() => setHow('written')}
                                    >
                                      As it is written
                                    </button>
                                  </div>
                                </div>
                                <Show when={filled().asks.length > 0}>
                                  <p class="fine emails-says">
                                    {givenWords(filled().asks)}. What the template fills in when the message is sent: a
                                    place with no value stays as it is written, and a condition goes the way you say.
                                    The values are kept for this project and put in here only: nothing is run or sent.
                                  </p>
                                </Show>
                                <Show when={filled().left.length > 0}>
                                  <p class="fine">
                                    Not understood, and left out of the message with the values put in:
                                  </p>
                                  <ul class="emails-left">
                                    <For each={filled().left}>
                                      {(left) => (
                                        <li>
                                          <code class="mono api-name">{left}</code>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                </Show>
                              </section>
                            )}
                          </Show>
                          <section aria-label="What mail clients do to it" class="emails-notes">
                            <h3 class="emails-kicker">What mail clients do to it</h3>
                            <Show
                              when={one().notes.length > 0}
                              fallback={
                                <p class="fine">
                                  Nothing was found that mail clients are known to break. Looked at by rule: its weight,
                                  scripts, styles kept in a file, pictures, and what it says of the dark.
                                </p>
                              }
                            >
                              <ol class="emails-note-list" aria-label="The notes">
                                <For each={one().notes}>
                                  {(note) => (
                                    <li
                                      classList={{
                                        danger: note.danger,
                                        picked: noteOnShow(one(), pickedNote())?.kind === note.kind,
                                      }}
                                    >
                                      <Show when={note.spots.length > 0} fallback={<Marked text={note.text} />}>
                                        {/* A note about elements of the message shows where the template has them. */}
                                        <button
                                          type="button"
                                          class="emails-note-pick"
                                          aria-pressed={noteOnShow(one(), pickedNote())?.kind === note.kind}
                                          title="Show where it is in the template"
                                          onClick={() => setPickedNote(note.kind)}
                                        >
                                          <Marked text={note.text} />
                                        </button>
                                      </Show>
                                    </li>
                                  )}
                                </For>
                              </ol>
                              <Show when={noteOnShow(one(), pickedNote())}>
                                {(note) => (
                                  <ul
                                    class="emails-spots"
                                    aria-label={`Where it is in the template: note ${one().notes.indexOf(note()) + 1}`}
                                  >
                                    <For each={note().spots}>
                                      {(spot) => (
                                        <li classList={{ danger: note().danger }}>
                                          <span class="emails-spot-n" aria-hidden="true">
                                            {one().notes.indexOf(note()) + 1}
                                          </span>
                                          <span class="emails-spot-said">
                                            {spot.line === null
                                              ? 'In the message (its line in the template cannot be told):'
                                              : `In the template at line ${spot.line}:`}
                                          </span>
                                          <code class="mono emails-spot-code" title={spot.text}>
                                            {spot.text}
                                          </code>
                                          <button
                                            type="button"
                                            class="btn tiny"
                                            onClick={() => openTemplate(one().path, spot.line ?? 1)}
                                          >
                                            {spot.line === null ? 'Open the template' : `Open at line ${spot.line}`}
                                          </button>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                )}
                              </Show>
                              <Show when={emailDangers(one()) > 0}>
                                <p class="fine">
                                  {emailDangers(one())} of these {emailDangers(one()) === 1 ? 'breaks' : 'break'} the
                                  message for a reader.
                                </p>
                              </Show>
                            </Show>
                          </section>
                          <Show when={emailShown(one(), how()).part}>
                            <p class="fine">
                              This is a part of a message: the layout that is put around it when it is sent is not
                              shown.
                            </p>
                          </Show>
                          <Show when={emailShown(one(), how()).filled && one().filled?.layout}>
                            {(layout) => (
                              <p class="fine">
                                Shown inside its layout, <code class="mono">{layout()}</code>.
                              </p>
                            )}
                          </Show>
                          <div class="emails-widths">
                            <div class="switcher" role="group" aria-label="Widths of the email">
                              <For each={EMAIL_WIDTHS}>
                                {(width) => (
                                  <button
                                    type="button"
                                    aria-pressed={widths().includes(width.width)}
                                    title={`${width.name}, ${width.width} pixels wide`}
                                    onClick={() => toggleWidth(width.width)}
                                  >
                                    {width.name} <span class="mono">{width.width}</span>
                                  </button>
                                )}
                              </For>
                            </div>
                            <span class="grow" />
                            <span class="fine">
                              {scale() < 1 ? `all at ${Math.round(scale() * 100)}%` : 'at their own size'}
                            </span>
                          </div>
                          <div
                            class="emails-frames"
                            role="group"
                            aria-label="The email at its widths"
                            tabindex="0"
                            ref={watchRoom}
                          >
                            <For each={shownWidths()}>
                              {(width) => (
                                <figure class="emails-frame">
                                  <figcaption class="fine">
                                    {width.name} <span class="mono">{width.width}</span>
                                  </figcaption>
                                  <div
                                    class="emails-scaled"
                                    style={{
                                      width: `${(width.width + 2) * scale()}px`,
                                      height: `${((heights()[width.width] ?? frameHeightFor(0)) + 2) * scale()}px`,
                                    }}
                                  >
                                    {/* Nothing runs in it and nothing in it can leave it: a mail client runs no script either. */}
                                    <iframe
                                      title={`${emailName(one().path)} at ${width.width}, ${theme()}`}
                                      sandbox="allow-same-origin"
                                      srcdoc={emailPage(html(), pictures(), theme())}
                                      style={{
                                        width: `${width.width}px`,
                                        height: `${heights()[width.width] ?? frameHeightFor(0)}px`,
                                        'color-scheme': theme(),
                                        transform: scale() < 1 ? `scale(${scale()})` : undefined,
                                      }}
                                      onLoad={(event) => measure(width.width, event.currentTarget)}
                                    />
                                  </div>
                                </figure>
                              )}
                            </For>
                          </div>
                        </>
                      )}
                    </Show>
                    <Show when={!one().filled && one().places.length > 0}>
                      <section class="emails-places" aria-label="Filled in when it is sent">
                        <h3 class="emails-kicker">Filled in when it is sent</h3>
                        <p class="fine">Shown here as it is written:</p>
                        <ul>
                          <For each={one().places}>
                            {(place) => (
                              <li>
                                <code class="mono api-name">{place}</code>
                              </li>
                            )}
                          </For>
                        </ul>
                      </section>
                    </Show>
                  </section>
                )}
              </Show>
            </div>
          </Show>
        )}
      </Show>
    </div>
  );
}
