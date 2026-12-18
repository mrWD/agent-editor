import { createSignal, createUniqueId, For, Show, type JSX } from 'solid-js';
import {
  PINNED_PROBLEM,
  readEndings,
  readPinnedMost,
  readRuler,
  readWidth,
  RULER_PROBLEM,
  WIDTH_PROBLEM,
  type AcceptWith,
  type Editing,
  type Indent,
  type IndentRule,
} from '../core/editing';
import { setSettings, type Settings } from '../core/settings';
import { Switch } from './bits';
import { SnippetSettings } from './SnippetSettings';

/**
 * The rows of Settings about typing in the editor: which key takes a
 * suggestion, where the line for the longest line stands, whether a file opens
 * with its imports folded, what is pinned above the code, the indentation
 * of all files, and the rules that
 * override it for the file endings they name. Each change is sent to the core
 * as it is made; what the core refuses is said next to the row it was made in.
 *
 * Abbreviations have a section of their own: with `part="abbreviations"` the
 * rows are whether they are offered and the user's own (see `SnippetSettings`).
 */

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const ACCEPT_KEYS: { value: AcceptWith; name: string }[] = [
  { value: 'tab', name: 'Tab' },
  { value: 'enter', name: 'Enter' },
  { value: 'either', name: 'Tab or Enter' },
];

/** The two things that make an indentation: how wide, and tabs or spaces. */
function IndentFields(props: {
  /** What the fields are about, for their names: "all files", "js, ts". */
  what: string;
  indent: Indent;
  disabled: boolean;
  onChange: (indent: Indent) => void;
  onProblem: (problem: string | null) => void;
}): JSX.Element {
  const typed = (text: string) => {
    const size = readWidth(text);
    if (size === null) return props.onProblem(WIDTH_PROBLEM);
    props.onProblem(null);
    if (size !== props.indent.size) props.onChange({ size, tabs: props.indent.tabs });
  };
  return (
    <>
      <input
        class="field indent-width mono"
        inputmode="numeric"
        aria-label={`Width of the indentation of ${props.what}`}
        title={props.indent.tabs ? 'How many columns wide a tab is shown' : 'How many spaces one step takes'}
        disabled={props.disabled}
        value={props.indent.size}
        onChange={(event) => typed(event.currentTarget.value)}
      />
      <select
        class="select-button"
        aria-label={`Indent ${props.what} with`}
        disabled={props.disabled}
        onChange={(event) => props.onChange({ size: props.indent.size, tabs: event.currentTarget.value === 'tabs' })}
      >
        <option value="spaces" selected={!props.indent.tabs}>
          Spaces
        </option>
        <option value="tabs" selected={props.indent.tabs}>
          Tabs
        </option>
      </select>
    </>
  );
}

export function EditingSettings(props: {
  editing: Editing;
  /** Called with all the settings as they are after a change. */
  onChanged: (now: Settings) => void;
  /** Which rows: those about typing (the default), or those about abbreviations. */
  part?: 'typing' | 'abbreviations';
}): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  /** What is wrong, by the row it was made in: "all", "new", or the place of a rule in the list. */
  const [problems, setProblems] = createSignal<Record<string, string | undefined>>({});
  /** True while the row for a new rule is open. */
  const [adding, setAdding] = createSignal(false);
  const [newEndings, setNewEndings] = createSignal('');
  const [newIndent, setNewIndent] = createSignal<Indent>({ size: 2, tabs: false });
  const acceptId = createUniqueId();
  const rulerId = createUniqueId();
  const newId = createUniqueId();

  const say = (row: string, problem: string | null) => setProblems((now) => ({ ...now, [row]: problem ?? undefined }));
  const indent = () => props.editing.indent;

  /** Sends one change, and says next to its row what the core made of it. Answers whether it was taken. */
  const send = async (row: string, change: Parameters<typeof setSettings>[0]): Promise<boolean> => {
    if (busy()) return false;
    setBusy(true);
    try {
      props.onChanged(await setSettings(change));
      say(row, null);
      return true;
    } catch (error) {
      say(row, message(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** The place of the line for the longest line was typed: a number moves it, an empty field takes it away. */
  const typedRuler = (text: string) => {
    const at = readRuler(text);
    if (at === undefined) return say('ruler', RULER_PROBLEM);
    say('ruler', null);
    if (at !== props.editing.ruler) void send('ruler', { ruler: at });
  };

  /** The number of pinned lines was typed. */
  const typedPinnedMost = (text: string) => {
    const most = readPinnedMost(text);
    if (most === null) return say('pinned', PINNED_PROBLEM);
    say('pinned', null);
    if (most !== props.editing.pinnedMost) void send('pinned', { pinnedMost: most });
  };

  /** The rules as they are, plain, with one of them changed or left out. */
  const rulesWith = (at: number, rule: IndentRule | null): IndentRule[] =>
    indent()
      .rules.map((known, place) => (place === at ? rule : known))
      .filter((known) => known !== null)
      .map((known) => ({ extensions: [...known.extensions], size: known.size, tabs: known.tabs }));

  const setAll = (all: Indent) => send('all', { indent: { ...all, rules: rulesWith(-1, null) } });
  const setRule = (at: number, rule: IndentRule | null) =>
    send(String(at), { indent: { size: indent().size, tabs: indent().tabs, rules: rulesWith(at, rule) } });

  const typedEndings = (at: number, rule: IndentRule, text: string) => {
    const extensions = readEndings(text);
    if (extensions.length === 0) return say(String(at), 'A rule names at least one file ending, such as ts.');
    void setRule(at, { ...rule, extensions });
  };

  const addRule = async () => {
    const extensions = readEndings(newEndings());
    if (extensions.length === 0) return say('new', 'Name at least one file ending, such as ts.');
    const rules = [...rulesWith(-1, null), { extensions, ...newIndent() }];
    if (await send('new', { indent: { size: indent().size, tabs: indent().tabs, rules } })) {
      setAdding(false);
      setNewEndings('');
    }
  };

  const problemOf = (row: string) => (
    <Show when={problems()[row]}>
      <span class="fine bad" role="alert">
        {problems()[row]}
      </span>
    </Show>
  );

  return (
    <Show
      when={props.part === 'abbreviations'}
      fallback={
        <>
          <div class="stage-row setting-row">
            <div class="setting-what">
              <label class="name" for={acceptId}>
                Accept a suggestion with
              </label>
              <span class="soft">
                The key that takes the suggestion picked in the list of completions. A key that does not take it keeps
                its own job while the list is open: Enter starts a new line, Tab indents.
              </span>
              {problemOf('accept')}
            </div>
            <select
              id={acceptId}
              class="select-button"
              disabled={busy()}
              onChange={(event) => void send('accept', { acceptWith: event.currentTarget.value as AcceptWith })}
            >
              <For each={ACCEPT_KEYS}>
                {(key) => (
                  <option value={key.value} selected={props.editing.acceptWith === key.value}>
                    {key.name}
                  </option>
                )}
              </For>
            </select>
          </div>

          <div class="stage-row setting-row">
            <div class="setting-what">
              <label class="name" for={rulerId}>
                Longest line, in characters
              </label>
              <span class="soft">
                A thin line stands in the editor after this many characters, so it is seen at a glance when a line of
                code gets longer. It only shows: nothing is wrapped, cut or refused. Leave the field empty for no line.
              </span>
              {problemOf('ruler')}
            </div>
            <input
              id={rulerId}
              class="field ruler-at mono"
              inputmode="numeric"
              placeholder="none"
              disabled={busy()}
              value={props.editing.ruler ?? ''}
              onChange={(event) => typedRuler(event.currentTarget.value)}
            />
          </div>

          <div class="stage-row setting-row">
            <div class="setting-what">
              <span class="name">Fold imports when a file opens</span>
              <span class="soft">
                The imports at the head of a file are folded into one line as the file opens, so the code starts at the
                top of the screen. They open with their arrow, and by themselves when a search or a jump lands in them.
              </span>
              {problemOf('foldImports')}
            </div>
            <Switch
              on={props.editing.foldImports}
              label="Fold imports when a file opens"
              disabled={busy()}
              onChange={(on) => void send('foldImports', { foldImports: on })}
            />
          </div>

          <div class="stage-row setting-row" role="group" aria-label="Pinned lines">
            <div class="setting-what">
              <span class="name">Pin the lines the code on screen belongs to</span>
              <span class="soft">
                The first line of the class, the function and the block the top of the screen is inside stays above the
                code while it is scrolled, so it is seen where you are without scrolling back. A press on a pinned line
                goes to it. The number is how many lines are pinned at most; where code is nested deeper, the innermost
                stay.
              </span>
              {problemOf('pinned')}
            </div>
            <div class="indent-choice">
              <input
                class="field indent-width mono"
                inputmode="numeric"
                aria-label="Most pinned lines"
                title="How many lines are pinned at most"
                disabled={busy() || !props.editing.pinned}
                value={props.editing.pinnedMost}
                onChange={(event) => typedPinnedMost(event.currentTarget.value)}
              />
              <Switch
                on={props.editing.pinned}
                label="Pin the lines the code on screen belongs to"
                disabled={busy()}
                onChange={(on) => void send('pinned', { pinned: on })}
              />
            </div>
          </div>

          <div class="stage-row setting-row" role="group" aria-label="Indentation for all files">
            <div class="setting-what">
              <span class="name">Indentation for all files</span>
              <span class="soft">
                What a new or empty file is indented with, and what Tab writes in it. A file that is indented another
                way already keeps its own, so no file is indented two ways; the line under the code says which is in
                use. With tabs, the number is how wide a tab is shown.
              </span>
              {problemOf('all')}
            </div>
            <div class="indent-choice">
              <IndentFields
                what="all files"
                indent={indent()}
                disabled={busy()}
                onChange={(all) => void setAll(all)}
                onProblem={(problem) => say('all', problem)}
              />
            </div>
          </div>

          <For each={indent().rules}>
            {(rule, at) => (
              <div
                class="stage-row setting-row"
                role="group"
                aria-label={`Indentation for ${rule.extensions.join(', ')}`}
              >
                <div class="setting-what">
                  <input
                    class="field mono indent-endings"
                    aria-label="File endings of this rule"
                    title="File endings without the dot, or whole file names such as Makefile, parted by commas"
                    spellcheck={false}
                    disabled={busy()}
                    value={rule.extensions.join(', ')}
                    onChange={(event) => typedEndings(at(), rule, event.currentTarget.value)}
                  />
                  {problemOf(String(at()))}
                </div>
                <div class="indent-choice">
                  <IndentFields
                    what={rule.extensions.join(', ')}
                    indent={rule}
                    disabled={busy()}
                    onChange={(changed) => void setRule(at(), { ...changed, extensions: rule.extensions })}
                    onProblem={(problem) => say(String(at()), problem)}
                  />
                  <button
                    type="button"
                    class="btn small ghost"
                    disabled={busy()}
                    onClick={() => void setRule(at(), null)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            )}
          </For>

          <div class="stage-row setting-row">
            <span class="setting-what soft">
              A rule gives the files whose endings it names an indentation of their own, in place of the one for all
              files. An ending is written without its dot; a whole file name, such as Makefile, works too.
            </span>
            <button
              type="button"
              class="btn small"
              aria-expanded={adding()}
              onClick={() => {
                say('new', null);
                setAdding(!adding());
              }}
            >
              Add a rule
            </button>
            <Show when={adding()}>
              <form
                class="card auto-form setting-form"
                aria-label="A new rule of indentation"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addRule();
                }}
              >
                <label for={newId}>File endings, parted by commas</label>
                <input
                  id={newId}
                  class="field mono"
                  placeholder="java, kt"
                  spellcheck={false}
                  value={newEndings()}
                  onInput={(event) => setNewEndings(event.currentTarget.value)}
                />
                <div class="indent-choice">
                  <IndentFields
                    what="the new rule"
                    indent={newIndent()}
                    disabled={busy()}
                    onChange={setNewIndent}
                    onProblem={(problem) => say('new', problem)}
                  />
                </div>
                {problemOf('new')}
                <div class="actions">
                  <button type="submit" class="btn primary" disabled={busy()}>
                    Add the rule
                  </button>
                  <button type="button" class="btn ghost" onClick={() => setAdding(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            </Show>
          </div>
        </>
      }
    >
      <div class="stage-row setting-row">
        <div class="setting-what">
          <span class="name">Offer abbreviations</span>
          <span class="soft">
            A few letters stand for a whole piece of code: <code>!</code> in an HTML file for the skeleton of a page,{' '}
            <code>ul&gt;li*3</code> for a list of three, <code>m10</code> in a style sheet for a margin,{' '}
            <code>def</code> or <code>clg</code> on a line of their own for a statement with its gaps. The abbreviation
            is the first row of the list of suggestions and is taken with the same key as any suggestion; until then
            what you typed stays as typed.
          </span>
          {problemOf('abbreviations')}
        </div>
        <Switch
          on={props.editing.abbreviations}
          label="Offer abbreviations"
          disabled={busy()}
          onChange={(on) => void send('abbreviations', { abbreviations: on })}
        />
      </div>

      <SnippetSettings snippets={props.editing.snippets} onChanged={props.onChanged} />
    </Show>
  );
}
