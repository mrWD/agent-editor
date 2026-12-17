import { createSignal, createUniqueId, For, Show, type JSX } from 'solid-js';
import type { Snippet } from '../core/editing';
import { setSettings, type Settings } from '../core/settings';
import { inShort } from '../editor/abbreviations';
import { languageName, SNIPPET_LANGUAGES } from '../editor/snippetLanguages';

/**
 * The rows of Settings with the abbreviations the user wrote: each is a few
 * letters, the code they stand for, and the language it is offered in. One is
 * added, changed and removed here; the whole list is sent to the core with
 * every change, and what the core refuses is said in the form it was made in.
 */

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What stands in the form: a new abbreviation, or one of the list being changed. */
type Draft = { at: number | null; typed: string; text: string; language: string };

/**
 * How a snippet starts, for its row in the list: its first line as it reads once taken, with the
 * words of its gaps and without the marks of the gaps that have none.
 */
const startOf = (text: string) =>
  inShort(text.replace(/\$\{(\d+)\|([^,|}]*)[^}]*\|\}/g, '$2').replace(/\$\{\d+\}|\$\d+/g, ''));

/** The value of the choice of a language that means every language. */
const EVERY = '';

export function SnippetSettings(props: {
  snippets: Snippet[];
  /** Called with all the settings as they are after a change. */
  onChanged: (now: Settings) => void;
}): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const [draft, setDraft] = createSignal<Draft | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const typedId = createUniqueId();
  const languageId = createUniqueId();
  const textId = createUniqueId();

  /** The list as it is, plain, to send with one of them changed, added or left out. */
  const all = (): Snippet[] =>
    props.snippets.map((one) => ({ typed: one.typed, text: one.text, language: one.language }));

  /** Sends the whole list, and answers whether the core took it. */
  const send = async (snippets: Snippet[]): Promise<boolean> => {
    if (busy()) return false;
    setBusy(true);
    try {
      props.onChanged(await setSettings({ snippets }));
      setProblem(null);
      return true;
    } catch (error) {
      setProblem(message(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const open = (now: Draft | null) => {
    setProblem(null);
    setDraft(now);
  };

  const save = async () => {
    const now = draft();
    if (!now) return;
    if (now.typed.trim() === '') return setProblem('Say what is typed for it: a few letters, such as todo.');
    if (now.text.trim() === '') return setProblem('Write the code the letters stand for.');
    const one: Snippet = {
      typed: now.typed.trim(),
      text: now.text,
      language: now.language === EVERY ? null : now.language,
    };
    const snippets = all();
    if (now.at === null) snippets.push(one);
    else snippets[now.at] = one;
    if (await send(snippets)) setDraft(null);
  };

  const remove = async (at: number) => {
    // The form may be open on the one that goes, or on one whose place in the list moves.
    setDraft(null);
    await send(all().filter((_, place) => place !== at));
  };

  /** The languages to choose from: those the editor names, and the one this abbreviation has, whatever it is called. */
  const languages = (chosen: string) =>
    chosen === EVERY || SNIPPET_LANGUAGES.some((one) => one.id === chosen)
      ? SNIPPET_LANGUAGES
      : [...SNIPPET_LANGUAGES, { id: chosen, name: chosen }];

  return (
    <div class="stage-row setting-row" role="group" aria-label="Your own abbreviations">
      <div class="setting-what">
        <span class="name">Your own abbreviations</span>
        <span class="soft">
          A few letters of your own for code you write often, in one language or in every one. In the code,{' '}
          <code>{'${1:name}'}</code> is a gap with a word in it, <code>$1</code> a gap without one, and <code>$0</code>{' '}
          where the caret ends up; Tab goes from gap to gap. Yours are offered like the editor&apos;s own, and one with
          the letters of the editor&apos;s own takes its place. A project brings more in{' '}
          <code>.vscode/*.code-snippets</code> and <code>.agent-editor/*.code-snippets</code>.
        </span>
        <Show when={problem() && !draft()}>
          <span class="fine bad" role="alert">
            {problem()}
          </span>
        </Show>
      </div>
      <button
        type="button"
        class="btn small"
        aria-expanded={draft()?.at === null}
        disabled={busy()}
        onClick={() => open(draft()?.at === null ? null : { at: null, typed: '', text: '', language: EVERY })}
      >
        Add an abbreviation
      </button>

      <Show when={props.snippets.length > 0}>
        <ul class="own-snippets" aria-label="The abbreviations you wrote">
          <For each={props.snippets}>
            {(snippet, at) => (
              <li class="own-snippet">
                <span class="own-snippet-typed mono">{snippet.typed}</span>
                <span class="own-snippet-for">
                  {snippet.language === null ? 'Every language' : languageName(snippet.language)}
                </span>
                <span class="own-snippet-text mono" title={snippet.text}>
                  {startOf(snippet.text)}
                </span>
                <button
                  type="button"
                  class="btn small ghost"
                  aria-label={`Change ${snippet.typed}`}
                  disabled={busy()}
                  onClick={() =>
                    open({ at: at(), typed: snippet.typed, text: snippet.text, language: snippet.language ?? EVERY })
                  }
                >
                  Change
                </button>
                <button
                  type="button"
                  class="btn small ghost"
                  aria-label={`Remove ${snippet.typed}`}
                  disabled={busy()}
                  onClick={() => void remove(at())}
                >
                  Remove
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={draft()}>
        {(now) => (
          <form
            class="card auto-form setting-form"
            aria-label={now().at === null ? 'A new abbreviation' : 'The abbreviation being changed'}
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <label for={typedId}>Typed as</label>
            <input
              id={typedId}
              class="field mono"
              placeholder="todo"
              spellcheck={false}
              autocapitalize="off"
              value={now().typed}
              onInput={(event) => setDraft({ ...now(), typed: event.currentTarget.value })}
            />
            <label for={languageId}>Offered in</label>
            <select
              id={languageId}
              class="select-button"
              onChange={(event) => setDraft({ ...now(), language: event.currentTarget.value })}
            >
              <option value={EVERY} selected={now().language === EVERY}>
                Every language
              </option>
              <For each={languages(now().language)}>
                {(one) => (
                  <option value={one.id} selected={now().language === one.id}>
                    {one.name}
                  </option>
                )}
              </For>
            </select>
            <label for={textId}>The code it stands for</label>
            <textarea
              id={textId}
              class="git-message mono"
              rows={Math.min(16, Math.max(4, now().text.split('\n').length + 1))}
              placeholder={'// TODO(${1:who}): $0'}
              spellcheck={false}
              value={now().text}
              onInput={(event) => setDraft({ ...now(), text: event.currentTarget.value })}
            />
            <span class="soft">
              Indent with spaces: the code is indented as the file it is taken in, a step for each step of yours.
            </span>
            <Show when={problem()}>
              <span class="fine bad" role="alert">
                {problem()}
              </span>
            </Show>
            <div class="actions">
              <button type="submit" class="btn primary" disabled={busy()}>
                {now().at === null ? 'Add the abbreviation' : 'Save the abbreviation'}
              </button>
              <button type="button" class="btn ghost" onClick={() => open(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </Show>
    </div>
  );
}
