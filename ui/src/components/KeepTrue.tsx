import { children, createSignal, createUniqueId, For, Show, type JSX } from 'solid-js';
import type { AiResult } from '../core/aisearch';
import { keepSiteLine } from '../core/checks';
import type { IndexResult } from '../core/indexing';
import type { SeoResult } from '../core/seo';
import {
  asksSomething,
  crawlersLetIn,
  geoKeep,
  GOOD_CLS,
  GOOD_LCP,
  indexingKeep,
  lineOf,
  llmsHolds,
  nojsKeep,
  seoKeep,
  speedKeep,
  WHOLE_SHARE,
  type GeoAsk,
  type IndexingAsk,
  type NojsAsk,
  type SeoAsk,
  type SiteAsk,
  type VitalsAsk,
  type Which,
} from '../core/sitelines';
import type { SpeedResult } from '../core/vitals';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * "Keep it true": what a block found, written down as a line of "Done when"
 * that the editor checks itself. The line is shown before the press, one
 * press adds it, and what it asks can be changed first. Asked again for the
 * same page, a line takes the place of the one that was there.
 */
function KeepTrue(props: {
  taskId: string;
  /** What the line asks. `null` when there is nothing to keep, with `why` saying so. */
  ask: SiteAsk | null;
  why?: string;
  /** What the editor does when it checks the line, in a sentence. */
  checks: string;
  /** The choices, when the block offers any. */
  children?: JSX.Element;
}): JSX.Element {
  const [kept, setKept] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const able = () => props.ask !== null && asksSomething(props.ask);
  // Read once: each reading of the children would make them anew.
  const asks = children(() => props.children);

  const keep = async () => {
    const ask = props.ask;
    if (!ask || busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      setKept((await keepSiteLine(props.taskId, ask)).line);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="keep-true" aria-label="Keep it true">
      <div class="api-send">
        <button type="button" class="btn small" disabled={!able() || busy()} onClick={() => void keep()}>
          Keep it true
        </button>
        <Show when={able()} fallback={<span class="fine">{props.why ?? 'Tick at least one thing to ask.'}</span>}>
          <code class="keep-line" aria-label="The line it adds to “Done when”">
            {lineOf(props.ask!)}
          </code>
        </Show>
      </div>
      <p class="fine">
        Adds this line to “Done when”: in this task, and in every other task of the project that gets the checks of its
        site (Health says which). {props.checks}
      </p>
      <Show when={asks()}>
        <details class="api-more">
          <summary>Change what it asks</summary>
          <div class="keep-asks">{asks()}</div>
        </details>
      </Show>
      <Show when={kept()}>
        {(line) => (
          <p class="fine" role="status">
            It is a check of “Done when” now: <span class="mono">{line()}</span>
          </p>
        )}
      </Show>
      <Show when={problem()}>
        <p class="banner danger" role="alert">
          <span class="grow">{problem()}</span>
        </p>
      </Show>
    </section>
  );
}

function Tick(props: { label: string; checked: boolean; set: (on: boolean) => void; disabled?: boolean }): JSX.Element {
  return (
    <label class="api-set-tick">
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.set(event.currentTarget.checked)}
      />
      {props.label}
    </label>
  );
}

/** The two things every line about findings can ask: whether warnings count, and whether old findings do. */
function CountAsks(props: {
  compared: boolean;
  errors: Which | undefined;
  warnings: Which | undefined;
  set: (errors: Which | undefined, warnings: Which | undefined) => void;
}): JSX.Element {
  const which = (): Which => props.errors ?? props.warnings ?? (props.compared ? 'new' : 'any');
  return (
    <>
      <Tick
        label="No errors"
        checked={props.errors !== undefined}
        set={(on) => props.set(on ? which() : undefined, props.warnings)}
      />
      <Tick
        label="No warnings either"
        checked={props.warnings !== undefined}
        set={(on) => props.set(props.errors, on ? which() : undefined)}
      />
      <Tick
        label="Only what the task brought counts, not what the base has too"
        checked={which() === 'new'}
        disabled={!props.compared}
        set={(on) => {
          const next: Which = on ? 'new' : 'any';
          props.set(props.errors && next, props.warnings && next);
        }}
      />
    </>
  );
}

const NO_BASE = 'No base was compared with, so only what holds by itself can be asked.';

/** The SEO of the page on show, as a line. */
export function KeepSeo(props: { taskId: string; result: SeoResult }): JSX.Element {
  const [changed, setChanged] = createSignal<Partial<SeoAsk> | null>(null);
  const compared = () => props.result.base.state === 'compared';
  const ask = (): SeoAsk => ({ ...seoKeep(props.result), ...changed() });
  const change = (next: Partial<SeoAsk>) => setChanged({ ...changed(), ...next });
  const holds = (name: 'canonical' | 'title' | 'description') => ask().same?.includes(name) ?? false;
  const hold = (name: 'canonical' | 'title' | 'description', on: boolean) =>
    change({ same: [...(ask().same ?? []).filter((one) => one !== name), ...(on ? [name] : [])] });
  return (
    <KeepTrue
      taskId={props.taskId}
      ask={ask()}
      checks="When the checks run, the editor reads this page of the task's service again, with the same page of the base beside it, and the check fails with the findings that broke it."
    >
      <CountAsks
        compared={compared()}
        errors={ask().errors}
        warnings={ask().warnings}
        set={(errors, warnings) => change({ errors, warnings })}
      />
      <For each={['canonical', 'title', 'description'] as const}>
        {(name) => (
          <Tick
            label={`The ${name === 'canonical' ? 'canonical address' : name} stays the base's`}
            checked={holds(name)}
            disabled={!compared()}
            set={(on) => hold(name, on)}
          />
        )}
      </For>
      <Show when={!compared()}>
        <span class="fine">{NO_BASE}</span>
      </Show>
    </KeepTrue>
  );
}

/** What a robot without scripts gets of the page on show, as a line. */
export function KeepWithout(props: { taskId: string; result: SeoResult }): JSX.Element {
  const id = createUniqueId();
  const [changed, setChanged] = createSignal<Partial<NojsAsk> | null>(null);
  const compared = () => props.result.base.state === 'compared' && props.result.base.share !== null;
  const usual = () => nojsKeep(props.result);
  const ask = (): NojsAsk | null => {
    const from = usual() ?? (changed() ? ({ kind: 'nojs', path: props.result.path } as NojsAsk) : null);
    return from ? { ...from, ...changed() } : null;
  };
  const change = (next: Partial<NojsAsk>) => setChanged({ ...changed(), ...next });
  return (
    <KeepTrue
      taskId={props.taskId}
      ask={ask()}
      why="The page shows no text, so there is no share of it to hold."
      checks="When the checks run, the editor asks the task's service for this page and loads it in a browser without a window, to set what the server sends against what a reader sees. That needs Chrome, Chromium or Edge on this computer."
    >
      <Tick
        label="At least"
        checked={ask()?.share !== undefined}
        set={(on) => change({ share: on ? (usual()?.share ?? WHOLE_SHARE) : undefined })}
      />
      <label class="sr-only" for={`keep-share-${id}`}>
        Percent of the text that must be in the HTML
      </label>
      <input
        id={`keep-share-${id}`}
        class="field mono api-budget-percent"
        type="number"
        min="1"
        max="100"
        value={ask()?.share ?? usual()?.share ?? WHOLE_SHARE}
        disabled={ask()?.share === undefined}
        onInput={(event) =>
          change({ share: Math.min(100, Math.max(1, Math.round(Number(event.currentTarget.value) || 1))) })
        }
      />
      <span>% of the text is in the HTML</span>
      <Tick
        label="No less of it than on the base"
        checked={ask()?.notLess ?? false}
        disabled={!compared()}
        set={(on) => change({ notLess: on || undefined })}
      />
      <Tick
        label="Nothing the base sends moves into JavaScript"
        checked={ask()?.notMoved ?? false}
        disabled={!compared()}
        set={(on) => change({ notMoved: on || undefined })}
      />
      <Show when={!compared()}>
        <span class="fine">{NO_BASE}</span>
      </Show>
    </KeepTrue>
  );
}

/** The walk through the site, as a line. */
export function KeepIndexing(props: { taskId: string; result: IndexResult }): JSX.Element {
  const [changed, setChanged] = createSignal<Partial<IndexingAsk> | null>(null);
  const compared = () => props.result.base.state === 'compared';
  const ask = (): IndexingAsk => ({ ...indexingKeep(props.result), ...changed() });
  return (
    <KeepTrue
      taskId={props.taskId}
      ask={ask()}
      checks="When the checks run, the editor goes through the site again, and through the base when one runs, and the check fails with the table of addresses and the findings that broke it."
    >
      <CountAsks
        compared={compared()}
        errors={ask().errors}
        warnings={ask().warnings}
        set={(errors, warnings) => setChanged({ errors, warnings })}
      />
      <Show when={!compared()}>
        <span class="fine">{NO_BASE}</span>
      </Show>
    </KeepTrue>
  );
}

/** How an AI search stands to the site, as a line. */
export function KeepAiSearch(props: { taskId: string; result: AiResult }): JSX.Element {
  const id = createUniqueId();
  const [changed, setChanged] = createSignal<Partial<GeoAsk> | null>(null);
  const compared = () => props.result.base.state === 'compared';
  const ask = (): GeoAsk => ({ ...geoKeep(props.result), ...changed() });
  const change = (next: Partial<GeoAsk>) => setChanged({ ...changed(), ...next });
  const names = (text: string) =>
    text
      .split(/[\s,;]+/)
      .map((name) => name.trim())
      .filter(Boolean);
  return (
    <KeepTrue
      taskId={props.taskId}
      ask={ask()}
      checks="When the checks run, the editor reads robots.txt and llms.txt of the task's service again and asks for its pages under each crawler's name, and the check fails naming the crawler that is kept out or the link that is dead."
    >
      <label for={`keep-crawlers-${id}`}>Crawlers that stay let in</label>
      <input
        id={`keep-crawlers-${id}`}
        class="field mono keep-crawlers"
        type="text"
        spellcheck={false}
        placeholder={crawlersLetIn(props.result).join(', ') || 'GPTBot, ClaudeBot'}
        value={(ask().allowed ?? []).join(', ')}
        onChange={(event) => change({ allowed: names(event.currentTarget.value) })}
      />
      <Tick
        label="The links of llms.txt answer 200"
        checked={ask().llmsLinks ?? false}
        set={(on) => change({ llmsLinks: on || undefined })}
      />
      <Show when={!llmsHolds(props.result)}>
        <span class="fine">That does not hold now: there is no llms.txt, or a link of it is dead.</span>
      </Show>
      <CountAsks
        compared={compared()}
        errors={ask().errors}
        warnings={ask().warnings}
        set={(errors, warnings) => change({ errors, warnings })}
      />
    </KeepTrue>
  );
}

/** The speed of the page that was measured, as a line. */
export function KeepSpeed(props: { taskId: string; result: SpeedResult }): JSX.Element {
  const id = createUniqueId();
  const [changed, setChanged] = createSignal<Partial<VitalsAsk> | null>(null);
  const compared = () => props.result.base.state === 'compared';
  const ask = (): VitalsAsk => ({ ...speedKeep(props.result), ...changed() });
  const change = (next: Partial<VitalsAsk>) => setChanged({ ...changed(), ...next });
  const percent = () => ask().against?.[0]?.percent ?? props.result.percent;
  const against = (metric: 'lcp' | 'cls' | 'tbt') => (ask().against ?? []).some((one) => one.metric === metric);
  const atMost = (metric: 'lcp' | 'cls') => (ask().atMost ?? []).some((one) => one.metric === metric);
  const setAgainst = (metric: 'lcp' | 'cls' | 'tbt', on: boolean) =>
    change({
      against: [
        ...(ask().against ?? []).filter((one) => one.metric !== metric),
        ...(on ? [{ metric, percent: percent() }] : []),
      ],
    });
  const setAtMost = (metric: 'lcp' | 'cls', on: boolean) =>
    change({
      atMost: [
        ...(ask().atMost ?? []).filter((one) => one.metric !== metric),
        ...(on ? [{ metric, value: metric === 'cls' ? GOOD_CLS : GOOD_LCP }] : []),
      ],
    });
  return (
    <KeepTrue
      taskId={props.taskId}
      ask={ask()}
      checks={`When the checks run, the editor loads this page in a browser again, as ${props.result.profile.name.toLowerCase()}, in turns with the base when one runs. That takes half a minute to two minutes, and one page is measured at a time on this computer.`}
    >
      <For each={['lcp', 'cls', 'tbt'] as const}>
        {(metric) => (
          <Tick
            label={`${metric.toUpperCase()} not worse than the base`}
            checked={against(metric)}
            disabled={!compared()}
            set={(on) => setAgainst(metric, on)}
          />
        )}
      </For>
      <label for={`keep-percent-${id}`}>by more than, in percent</label>
      <input
        id={`keep-percent-${id}`}
        class="field mono api-budget-percent"
        type="number"
        min="0"
        max="1000"
        value={percent()}
        disabled={!compared() || (ask().against ?? []).length === 0}
        onInput={(event) => {
          const next = Math.min(1000, Math.max(0, Number(event.currentTarget.value) || 0));
          change({ against: (ask().against ?? []).map((one) => ({ ...one, percent: next })) });
        }}
      />
      <Tick label={`CLS at most ${GOOD_CLS}`} checked={atMost('cls')} set={(on) => setAtMost('cls', on)} />
      <Tick label={`LCP at most ${GOOD_LCP / 1000} s`} checked={atMost('lcp')} set={(on) => setAtMost('lcp', on)} />
      <Show when={!compared()}>
        <span class="fine">{NO_BASE}</span>
      </Show>
    </KeepTrue>
  );
}
