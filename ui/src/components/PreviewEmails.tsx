import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js';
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
  givenWords,
  readEmail,
  readEmailList,
  weightWords,
  type Email,
  type EmailHow,
  type EmailList,
} from '../core/emails';
import { createKept } from '../core/kept';
import { addShown } from '../core/previewState';
import { sizeOf } from '../core/sizes';
import { Grip } from './Grip';
import { Marked, SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Preview of the emails of a project. An email is a page nobody opens in
 * a browser: it is read in a mail client, in a narrow column, often in the
 * dark and often with its pictures held back. So a template is shown the way
 * it is written, at the widths mail is read at, in light or in dark, with or
 * without its pictures, and beside it stands what mail clients are known to
 * do to a message like it.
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
  const [widths, setWidths] = createKept<number[]>(`task:${taskId}:emails.widths`, [320, 600]);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);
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
        setHanded(null);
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

  const show = (one: Email) => {
    const made = emailForAgent(one);
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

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
              </nav>
              <Grip name="list" edge="right" label="Drag to make the list of emails wider or narrower" />
              <Show when={email()} fallback={<p class="bottom-note">Reading the template</p>}>
                {(one) => (
                  <section class="api-one" aria-label="Email">
                    <h2 class="api-title">
                      <span class="mono">{one().path}</span>
                      <Show when={one().html !== null}>
                        <span class="fine">
                          shown {emailShown(one(), how()).filled ? 'with its values put in' : one().made} ·{' '}
                          {weightWords(one().bytes)}
                        </span>
                      </Show>
                    </h2>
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
                          <div class="emails-look">
                            <Show when={one().filled}>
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
                            </Show>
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
                            <div class="switcher" role="group" aria-label="Theme of the email">
                              <button
                                type="button"
                                aria-pressed={theme() === 'light'}
                                onClick={() => setTheme('light')}
                              >
                                Light
                              </button>
                              <button type="button" aria-pressed={theme() === 'dark'} onClick={() => setTheme('dark')}>
                                Dark
                              </button>
                            </div>
                            <div class="switcher" role="group" aria-label="Pictures of the email">
                              <button type="button" aria-pressed={pictures()} onClick={() => setPictures(true)}>
                                Pictures shown
                              </button>
                              <button type="button" aria-pressed={!pictures()} onClick={() => setPictures(false)}>
                                Held back
                              </button>
                            </div>
                          </div>
                          <Show when={one().filled}>
                            {(filled) => (
                              <section class="emails-values" aria-label="Values of the message">
                                <details open>
                                  <summary>
                                    <h3 class="api-level">Values</h3>
                                    <span class="fine">{givenWords(filled().asks)}</span>
                                  </summary>
                                  <Show
                                    when={filled().asks.length > 0}
                                    fallback={
                                      <p class="fine">This template has no place a value could be given for.</p>
                                    }
                                  >
                                    <p class="fine emails-says">
                                      What the template fills in when the message is sent. Give a value and the message
                                      is shown with it; a place with none stays as it is written. A condition is not
                                      worked out: you say which way it goes. The values are kept for this project and
                                      are put in here only: nothing of the project is run, and nothing is sent.
                                    </p>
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
                                                      rows="3"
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
                                    <Show when={filled().asks.some((ask) => ask.value !== null)}>
                                      <div>
                                        <button type="button" class="btn tiny" onClick={() => void forget()}>
                                          Take all values away
                                        </button>
                                      </div>
                                    </Show>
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
                                </details>
                              </section>
                            )}
                          </Show>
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
                          <div class="emails-frames" role="group" aria-label="The email at its widths" tabindex="0">
                            <For each={shownWidths()}>
                              {(width) => (
                                <figure class="emails-frame">
                                  <figcaption class="fine">
                                    {width.name} <span class="mono">{width.width}</span>
                                  </figcaption>
                                  {/* Nothing runs in it and nothing in it can leave it: a mail client runs no script either. */}
                                  <iframe
                                    title={`${emailName(one().path)} at ${width.width}, ${theme()}`}
                                    sandbox="allow-same-origin"
                                    srcdoc={emailPage(html(), pictures(), theme())}
                                    style={{
                                      width: `${width.width}px`,
                                      height: `${heights()[width.width] ?? frameHeightFor(0)}px`,
                                      'color-scheme': theme(),
                                    }}
                                    onLoad={(event) => measure(width.width, event.currentTarget)}
                                  />
                                </figure>
                              )}
                            </For>
                          </div>
                          <p class="fine emails-says">
                            Dark is the message's own dark: what its styles say for a reader whose system is dark. A
                            mail client that darkens messages by itself is not imitated, and neither is the way one
                            client or another draws a table.
                          </p>
                        </>
                      )}
                    </Show>
                    <Show when={!one().filled && one().places.length > 0}>
                      <section class="emails-places" aria-label="Filled in when it is sent">
                        <h3 class="api-level">Filled in when it is sent</h3>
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
                    <Show when={one().html !== null}>
                      <section aria-label="What mail clients do to it">
                        <h3 class="api-level">What mail clients do to it</h3>
                        <Show
                          when={one().notes.length > 0}
                          fallback={
                            <p class="fine">
                              Nothing was found that mail clients are known to break. Looked at by rule: its weight,
                              scripts, styles kept in a file, pictures, and what it says of the dark.
                            </p>
                          }
                        >
                          <ul class="db-steps">
                            <For each={one().notes}>
                              {(note) => (
                                <li classList={{ danger: note.danger }}>
                                  <Marked text={note.text} />
                                </li>
                              )}
                            </For>
                          </ul>
                          <Show when={emailDangers(one()) > 0}>
                            <p class="fine">
                              {emailDangers(one())} of these {emailDangers(one()) === 1 ? 'breaks' : 'break'} the
                              message for a reader.
                            </p>
                          </Show>
                        </Show>
                      </section>
                    </Show>
                    <div class="api-send">
                      <button type="button" class="btn small" onClick={() => show(one())}>
                        Show it to the agent
                      </button>
                      <Show when={handed() === emailForAgent(one()).title}>
                        <span class="fine">It goes along with your next message.</span>
                      </Show>
                    </div>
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
