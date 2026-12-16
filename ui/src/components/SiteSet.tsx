import { createEffect, createSignal, For, on, Show, type JSX } from 'solid-js';
import { keepSiteSet, type SiteSet } from '../core/store';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The kinds of line a set can give every task, in the order they are shown, with what each does. */
const KINDS: { id: 'seo' | 'nojs' | 'indexing' | 'geo' | 'vitals'; name: string; does: string }[] = [
  {
    id: 'seo',
    name: 'SEO of each page',
    does: 'The task brings no error for search robots, and keeps the canonical address and the title.',
  },
  {
    id: 'nojs',
    name: 'Each page without JavaScript',
    does: 'What the server sends in the HTML stays there. Loads the page in a browser of this computer.',
  },
  {
    id: 'indexing',
    name: 'Indexing of the site',
    does: 'A walk through the whole site finds no error the task brought.',
  },
  {
    id: 'geo',
    name: 'AI search',
    does: 'The crawlers named below stay let in, and the task brings no error for an AI search.',
  },
  {
    id: 'vitals',
    name: 'Speed of each page',
    does: 'The page is loaded in a browser, in turns with the base: half a minute to two minutes a page, one at a time.',
  },
];

/** One name on each line, or between commas: what a person types into a list. */
const listed = (text: string, by: RegExp) =>
  text
    .split(by)
    .map((one) => one.trim())
    .filter(Boolean);

/** A number a field holds, or `null` for a field left empty. */
const numberOr = (text: string): number | null => {
  const value = Number(text.trim().replace(',', '.'));
  return text.trim() === '' || !Number.isFinite(value) ? null : value;
};

/**
 * The set of checks of a project's site: the pages to check, the thresholds,
 * which kinds of line every task gets, and which tasks those are. The lines
 * are written by the core from what is kept here, and shown under the form
 * as they stand in "Done when".
 */
export function SiteSetCard(props: {
  projectId: string;
  name: string;
  set: SiteSet;
  /** The lines the kept set comes to, as the project's checks have them. */
  lines: string[];
  /** The crawlers a set may name, and the files a page is made of when the project does not say. */
  crawlers: string[];
  frontend: string[];
  onKept: () => void;
}): JSX.Element {
  // What is typed over the kept set, until it is kept in its turn.
  const [edited, setEdited] = createSignal<SiteSet | null>(null);
  const [touched, setTouched] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [kept, setKept] = createSignal(false);
  const draft = () => edited() ?? props.set;
  // The set was read again: what was kept a moment ago is in it now.
  createEffect(
    on(
      () => props.set,
      () => {
        if (!touched()) setEdited(null);
      },
    ),
  );
  const change = (next: Partial<SiteSet>) => {
    setTouched(true);
    setKept(false);
    setEdited({ ...draft(), ...next });
  };
  const id = (name: string) => `site-set-${name}-${props.projectId}`;
  const asked = () => KINDS.filter((kind) => draft()[kind.id]).length;

  const keep = async () => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      const answer = await keepSiteSet(props.projectId, draft());
      setEdited(answer.set);
      setTouched(false);
      setKept(true);
      props.onKept();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details class="site-set">
      <summary class="stage-row">
        <span class="project-tag">{props.name}</span>
        <span class="name">Checks of the site</span>
        <span class="fine">
          {props.lines.length === 0
            ? 'none kept'
            : `${props.lines.length} ${props.lines.length === 1 ? 'line' : 'lines'}, for ${props.set.everyTask ? 'every task' : 'a task that changes the frontend'}`}
        </span>
      </summary>
      <div class="site-set-form">
        <label for={id('routes')}>The pages to check, one on a line, from the site's own top</label>
        <textarea
          id={id('routes')}
          class="git-message mono"
          rows="3"
          spellcheck={false}
          placeholder={'/\n/pricing'}
          value={draft().routes.join('\n')}
          onInput={(event) => change({ routes: listed(event.currentTarget.value, /\n/) })}
        />

        <fieldset class="site-set-group">
          <legend>What every such task gets in “Done when”</legend>
          <For each={KINDS}>
            {(kind) => (
              <label class="site-set-kind">
                <input
                  type="checkbox"
                  checked={draft()[kind.id]}
                  onChange={(event) => change({ [kind.id]: event.currentTarget.checked })}
                />
                <span>
                  {kind.name}
                  <span class="fine"> {kind.does}</span>
                </span>
              </label>
            )}
          </For>
        </fieldset>

        <fieldset class="site-set-group">
          <legend>How strictly</legend>
          <div class="site-set-fields">
            <label for={id('share')}>At least this much of a page's text is in the HTML, in percent</label>
            <input
              id={id('share')}
              class="field mono"
              inputmode="numeric"
              placeholder="no less than on the base"
              value={draft().share ?? ''}
              onInput={(event) => {
                const share = numberOr(event.currentTarget.value);
                change({ share: share === null ? null : Math.round(share) });
              }}
            />
            <label for={id('percent')}>The largest paint may be slower than the base's by, in percent</label>
            <input
              id={id('percent')}
              class="field mono"
              inputmode="decimal"
              value={draft().percent}
              onInput={(event) => change({ percent: numberOr(event.currentTarget.value) ?? 0 })}
            />
            <label for={id('cls')}>A page shifts by itself at most (CLS)</label>
            <input
              id={id('cls')}
              class="field mono"
              inputmode="decimal"
              placeholder="not asked"
              value={draft().cls ?? ''}
              onInput={(event) => change({ cls: numberOr(event.currentTarget.value) })}
            />
            <label for={id('lcp')}>Its largest thing is drawn within, in seconds (LCP)</label>
            <input
              id={id('lcp')}
              class="field mono"
              inputmode="decimal"
              placeholder="not asked"
              value={draft().lcp === null ? '' : draft().lcp! / 1000}
              onInput={(event) => {
                const seconds = numberOr(event.currentTarget.value);
                change({ lcp: seconds === null ? null : Math.round(seconds * 1000) });
              }}
            />
            <span>A page is loaded as</span>
            <span class="api-send">
              <For each={['mobile', 'desktop']}>
                {(profile) => (
                  <label class="api-set-tick">
                    <input
                      type="checkbox"
                      checked={draft().profiles.includes(profile)}
                      onChange={(event) =>
                        change({
                          profiles: ['mobile', 'desktop'].filter((one) =>
                            one === profile ? event.currentTarget.checked : draft().profiles.includes(one),
                          ),
                        })
                      }
                    />
                    {profile === 'mobile' ? 'a phone' : 'a desktop'}
                  </label>
                )}
              </For>
            </span>
            <label for={id('crawlers')}>Crawlers of AI companies that stay let in</label>
            <input
              id={id('crawlers')}
              class="field mono"
              type="text"
              spellcheck={false}
              placeholder="GPTBot, ClaudeBot, PerplexityBot"
              title={`The crawlers that are looked at: ${props.crawlers.join(', ')}`}
              value={draft().crawlers.join(', ')}
              onChange={(event) => change({ crawlers: listed(event.currentTarget.value, /[\s,;]+/) })}
            />
          </div>
        </fieldset>

        <fieldset class="site-set-group">
          <legend>Which tasks get them</legend>
          <label class="api-set-tick">
            <input
              type="radio"
              name={id('who')}
              checked={!draft().everyTask}
              onChange={() => change({ everyTask: false })}
            />
            A task that changes the frontend
          </label>
          <label class="api-set-tick">
            <input
              type="radio"
              name={id('who')}
              checked={draft().everyTask}
              onChange={() => change({ everyTask: true })}
            />
            Every task of the project
          </label>
          <Show when={!draft().everyTask}>
            <label for={id('frontend')}>
              A task changes the frontend when a file it changed since it left the base branch, committed or not, is one
              of these. One on a line: <span class="mono">*</span> is any name, <span class="mono">**</span> any
              folders, <span class="mono">!</span> in front takes files out again.
            </label>
            <textarea
              id={id('frontend')}
              class="git-message mono"
              rows="6"
              spellcheck={false}
              value={draft().frontend.join('\n')}
              onInput={(event) => change({ frontend: listed(event.currentTarget.value, /\n/) })}
            />
            <div class="api-send">
              <button type="button" class="btn tiny ghost" onClick={() => change({ frontend: props.frontend })}>
                Put the usual list back
              </button>
            </div>
          </Show>
          <span class="fine">A line can be turned on or off for one task in its Checks, whatever is said here.</span>
        </fieldset>

        <div class="api-send">
          <button type="button" class="btn small primary" disabled={busy() || !touched()} onClick={() => void keep()}>
            Keep this set
          </button>
          <Show when={kept()}>
            <span class="fine" role="status">
              Kept.{' '}
              {asked() === 0
                ? 'It asks nothing, so no task gets a line from it.'
                : 'Every task it is for has these lines now.'}
            </span>
          </Show>
        </div>
        <Show when={problem()}>
          <p class="banner danger" role="alert">
            <span class="grow">{problem()}</span>
          </p>
        </Show>

        <Show when={props.lines.length > 0}>
          <h3 class="api-level">The lines it comes to</h3>
          <ul class="site-set-lines" aria-label={`The lines of the set of ${props.name}`}>
            <For each={props.lines}>{(line) => <li class="mono">{line}</li>}</For>
          </ul>
        </Show>
      </div>
    </details>
  );
}
