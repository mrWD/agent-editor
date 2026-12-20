import { createEffect, createMemo, createSignal, createUniqueId, For, on, Show, type JSX } from 'solid-js';
import { go, RACE_VIEW, taskHref } from '../app/router';
import { failedNote, setRaceNotice } from '../core/race';
import { startRace, state as app } from '../core/store';
import {
  filesOf,
  kindWord,
  LINK_KINDS,
  linesOf,
  linkWords,
  proofOf,
  raceText,
  stateWord,
  whyExplained,
  whyWords,
  type Block,
  type BlockKind,
  type BlockState,
  type Found,
  type LinkKind,
  type Place,
} from '../core/plan';
import { ago, Chip } from './bits';

/**
 * The parts of the Plan view: the mark of a block's state, the tip that says
 * the rest of a block, the lines of Engineering mode and their palette, the
 * card that matches a block with the code, and the picker of a race.
 */

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The two letters of an agent, by its id. */
export const shortOf = (agentId: string | null | undefined) =>
  agentId === 'you' ? 'You' : (app.agents.find((agent) => agent.id === agentId)?.short ?? 'Ag');
/** The name of an agent, by its id. */
export const nameOf = (agentId: string | null | undefined, fallback = 'the agent') =>
  app.agents.find((agent) => agent.id === agentId)?.name ?? fallback;

/** The mark of a state: a ring drawn as the state's outline is, a check for what is done. */
export function StatusMark(props: { state: BlockState }): JSX.Element {
  return (
    <span class={`plan-mark ${props.state}`} aria-hidden="true">
      <Show when={props.state === 'built' || props.state === 'done'}>
        <svg width="10" height="10" viewBox="0 0 12 12">
          <path
            d="M2.5 6.5l2.5 2.5 4.5-5"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </Show>
      <Show when={props.state === 'building'}>
        <i />
      </Show>
    </span>
  );
}

/** A place in the code in words: "rateLimit.ts, lines 4 to 9". */
export const placeWords = (place: Place) => {
  const lines = linesOf(place);
  return lines ? `${place.path}, ${lines}` : place.path;
};

/**
 * What a block of the chart says when it is pointed at or reached with the keyboard: who built it, where
 * and how, what proves it, and where the user said it is in the code. The chart itself shows only the
 * number, the name and the state.
 */
export function BlockTip(props: {
  id: string;
  block: Block;
  number: number | undefined;
  /** Where the block is on screen. */
  at: DOMRect;
  /** The agent of the task, for a block nobody named an agent for. */
  taskAgent: string;
}): JSX.Element {
  const block = () => props.block;
  const below = () => props.at.bottom + 220 < window.innerHeight;
  const style = () => ({
    left: `${Math.max(8, Math.min(props.at.left, window.innerWidth - 360))}px`,
    ...(below()
      ? { top: `${props.at.bottom + 8}px` }
      : { bottom: `${Math.max(8, window.innerHeight - props.at.top + 8)}px` }),
  });
  const files = () => filesOf(block());
  const proof = () => proofOf(block());
  return (
    <div class="plan-tip" role="tooltip" id={props.id} style={style()}>
      <p class="plan-tip-head">
        <Show when={props.number}>
          <span class="plan-num">{props.number}</span>
        </Show>
        {block().text}
      </p>
      <dl>
        <Show when={block().kind !== 'note'}>
          <dt>{block().kind === 'step' || block().kind === 'ask' ? 'Stands' : 'Is'}</dt>
          <dd>
            {block().kind === 'step' || block().kind === 'ask' ? stateWord(block().state) : kindWord[block().kind]}
          </dd>
        </Show>
        <Show when={block().state === 'built' || block().state === 'building' || block().state === 'proposed'}>
          <dt>
            {block().state === 'proposed' ? 'Proposed by' : block().state === 'built' ? 'Built by' : 'Built now by'}
          </dt>
          <dd class="plan-tip-by">
            <Chip agentId={block().by ?? ''} short={shortOf(block().by)} flat />
            {block().byName ?? nameOf(block().by)}
            <Show when={block().at}> · {ago(block().at!)}</Show>
          </dd>
        </Show>
        <Show when={block().state === 'done' || block().state === 'yours'}>
          <dt>By</dt>
          <dd class="plan-tip-by">
            <Chip agentId="you" short="You" flat />
            you
            <Show when={block().state === 'done' && block().at}> · {ago(block().at!)}</Show>
          </dd>
        </Show>
        <Show
          when={
            (block().kind === 'step' || block().kind === 'ask') &&
            block().state !== 'built' &&
            block().state !== 'done' &&
            block().state !== 'before' &&
            block().state !== 'yours'
          }
        >
          <dt>Builds it</dt>
          <dd class="plan-tip-by">
            <Chip agentId={block().agent ?? props.taskAgent} short={shortOf(block().agent ?? props.taskAgent)} flat />
            {nameOf(block().agent ?? props.taskAgent)}
            {block().agent ? '' : ', the task’s agent'}
          </dd>
        </Show>
        <Show when={files().length > 0}>
          <dt>Code</dt>
          <dd class="m">
            {files()[0].place.path}
            {files()[0].words ? `, ${files()[0].words}` : ''}
            {files().length > 1 ? ` and ${files().length - 1} more ${files().length === 2 ? 'file' : 'files'}` : ''}
          </dd>
        </Show>
        <Show when={block().how || block().added !== undefined}>
          <dt>How</dt>
          <dd>
            <Show when={block().how}>
              <span class="m">{block().how}</span>{' '}
            </Show>
            <Show when={block().added !== undefined}>
              <span class="plan-tip-added">+{block().added}</span>{' '}
              <span class="plan-tip-removed">−{block().removed ?? 0}</span>
            </Show>
          </dd>
        </Show>
        <Show when={block().state === 'built'}>
          <dt>Proved by</dt>
          <dd>
            <Show
              when={proof().tests.length + proof().files.length > 0}
              fallback={<span class="fine">No test was named</span>}
            >
              {[...proof().tests.map((test) => `“${test}”`), ...proof().files.map((place) => place.path)].join(', ')}
            </Show>
          </dd>
        </Show>
        <Show when={block().code}>
          {(code) => (
            <>
              <dt>In the code</dt>
              <dd>
                <Show when={code().place} fallback="Not in the code yet, you said">
                  {(place) => <span class="m">{placeWords(place())}</span>}
                </Show>
              </dd>
            </>
          )}
        </Show>
        <Show when={block().details && block().kind !== 'note'}>
          <dt>Should</dt>
          <dd>{block().details}</dd>
        </Show>
      </dl>
    </div>
  );
}

// ----- the lines of Engineering mode -----

/** The ends of each kind of line: a hollow triangle, a diamond, an open or a filled arrowhead. */
export function LinkMarkers(props: { prefix: string }): JSX.Element {
  return (
    <defs>
      <marker
        id={`${props.prefix}-triangle`}
        orient="auto"
        markerWidth="12"
        markerHeight="12"
        refX="11"
        refY="6"
        markerUnits="userSpaceOnUse"
      >
        <path d="M1 1 L11 6 L1 11 Z" class="hollow" />
      </marker>
      <marker
        id={`${props.prefix}-diamond`}
        orient="auto-start-reverse"
        markerWidth="16"
        markerHeight="10"
        refX="1"
        refY="5"
        markerUnits="userSpaceOnUse"
      >
        <path d="M1 5 L8 1 L15 5 L8 9 Z" class="solid" />
      </marker>
      <marker
        id={`${props.prefix}-diamond-open`}
        orient="auto-start-reverse"
        markerWidth="16"
        markerHeight="10"
        refX="1"
        refY="5"
        markerUnits="userSpaceOnUse"
      >
        <path d="M1 5 L8 1 L15 5 L8 9 Z" class="hollow" />
      </marker>
      <marker
        id={`${props.prefix}-open`}
        orient="auto"
        markerWidth="10"
        markerHeight="10"
        refX="9"
        refY="5"
        markerUnits="userSpaceOnUse"
      >
        <path d="M1 1 L9 5 L1 9" class="line" />
      </marker>
      <marker
        id={`${props.prefix}-filled`}
        orient="auto"
        markerWidth="10"
        markerHeight="10"
        refX="9"
        refY="5"
        markerUnits="userSpaceOnUse"
      >
        <path d="M1 1 L9 5 L1 9 Z" class="solid" />
      </marker>
    </defs>
  );
}

/** Which ends a kind of line has, by the markers above. */
export function endsOf(kind: LinkKind | 'flow', prefix: string): { start?: string; end?: string } {
  const url = (name: string) => `url(#${prefix}-${name})`;
  switch (kind) {
    case 'inheritance':
    case 'realisation':
      return { end: url('triangle') };
    case 'composition':
      return { start: url('diamond') };
    case 'aggregation':
      return { start: url('diamond-open') };
    case 'dependency':
    case 'async':
      return { end: url('open') };
    default:
      return { end: url('filled') };
  }
}

/** A short line of a kind, as the palette shows it beside its name. */
export function LinkSample(props: { kind: LinkKind }): JSX.Element {
  const prefix = createUniqueId();
  const ends = () => endsOf(props.kind, prefix);
  return (
    <svg class="plan-link-sample" width="34" height="12" viewBox="0 0 34 12" aria-hidden="true">
      <LinkMarkers prefix={prefix} />
      <line
        class={`plan-link ${props.kind}`}
        x1="3"
        y1="6"
        x2="31"
        y2="6"
        marker-start={ends().start}
        marker-end={ends().end}
      />
    </svg>
  );
}

/** What the palette adds: the flow, the structure. */
const flowItems: { kind: BlockKind; word: string; more?: string }[] = [
  { kind: 'step', word: 'Step' },
  { kind: 'ask', word: 'Question' },
  { kind: 'loop', word: 'Loop', more: 'for each, while' },
  { kind: 'note', word: 'Note' },
];
const structureItems: { kind: BlockKind; word: string; more?: string }[] = [
  { kind: 'interface', word: 'Interface', more: '«interface»' },
  { kind: 'class', word: 'Class' },
  { kind: 'abstract', word: 'Abstract class', more: '«abstract»' },
  { kind: 'component', word: 'Component' },
  { kind: 'outside', word: 'Outside system' },
];

/** The small picture of a kind of element in the palette. */
function KindPicture(props: { kind: BlockKind }): JSX.Element {
  return <span class={`plan-kind-pic ${props.kind}`} aria-hidden="true" />;
}

/**
 * The palette of Engineering mode: what can be added, and the kinds of link, each with what it means.
 * It is also the legend of the lines.
 */
export function Palette(props: {
  armed: LinkKind | null;
  onAdd: (kind: BlockKind) => void;
  onArm: (kind: LinkKind | null) => void;
}): JSX.Element {
  const Item = (item: { kind: BlockKind; word: string; more?: string }) => (
    <button
      type="button"
      class="plan-palette-item"
      title={`Adds ${kindWord[item.kind].toLowerCase()}`}
      onClick={() => props.onAdd(item.kind)}
    >
      <KindPicture kind={item.kind} />
      <span class="grow">{item.word}</span>
      <Show when={item.more}>
        <span class="plan-palette-more" aria-hidden="true">
          {item.more}
        </span>
      </Show>
    </button>
  );
  return (
    <aside class="plan-palette" aria-label="Palette">
      <h3>Flow</h3>
      <div role="group" aria-label="Add to the flow">
        <For each={flowItems}>{(item) => <Item {...item} />}</For>
      </div>
      <h3>Structure</h3>
      <div role="group" aria-label="Add to the structure">
        <For each={structureItems}>{(item) => <Item {...item} />}</For>
      </div>
      <h3>Links · what each line means</h3>
      <div role="group" aria-label="Kinds of link">
        <For each={LINK_KINDS}>
          {(kind) => (
            <button
              type="button"
              class="plan-palette-item"
              aria-pressed={props.armed === kind}
              title={`Drag from the dot of one element to another to draw ${linkWords[kind].name.toLowerCase()}`}
              onClick={() => props.onArm(props.armed === kind ? null : kind)}
            >
              <LinkSample kind={kind} />
              <span class="grow">{linkWords[kind].name}</span>
              <span class="plan-palette-more" aria-hidden="true">
                {linkWords[kind].verb}
              </span>
            </button>
          )}
        </For>
      </div>
      <p class="fine">
        {props.armed
          ? `Drag from the dot of one element to another: ${linkWords[props.armed].name.toLowerCase()}.`
          : 'Pick a link, then drag from the dot of one element to another.'}
      </p>
    </aside>
  );
}

// ----- matching a block with the code -----

/**
 * One block in "Match with the code": where it seems to be, by which rule, and the three answers. What
 * the user says is kept with the block; the code itself is not changed.
 */
export function MatchCard(props: {
  block: Block;
  number: number | undefined;
  found: Found[] | undefined;
  files: string[];
  act: (work: () => Promise<unknown>) => Promise<void>;
  save: (said: { place: Place | null; why?: string; name?: string | null } | 'clear') => Promise<unknown>;
  open: (place: Place) => void;
}): JSX.Element {
  const [shown, setShown] = createSignal(0);
  const [picking, setPicking] = createSignal(false);
  const [file, setFile] = createSignal('');
  const [first, setFirst] = createSignal('');
  const [last, setLast] = createSignal('');
  // A new match starts at the surest place again.
  createEffect(
    on(
      () => props.found,
      () => setShown(0),
    ),
  );

  const code = () => props.block.code;
  /** What stands as the block's place: what the user said, else what it was built or drawn in. */
  const kept = createMemo((): Found | null => {
    const said = code();
    if (said) {
      if (!said.place) return null;
      const first = props.found?.[0];
      if (first && first.place.path === said.place.path && first.place.line === said.place.line) return first;
      return { place: said.place, why: said.why, name: said.name ?? null, kind: null, changed: false, excerpt: [] };
    }
    return props.found?.find((one) => one.why === 'built' || one.why === 'drawn') ?? null;
  });
  const proposals = () => (props.found ?? []).filter((one) => one !== kept());
  const current = () => proposals()[shown()] ?? null;
  const tag = () => {
    if (code() && !code()!.place) return 'Not in the code yet';
    if (kept()) return 'In the code';
    if (props.found === undefined) return 'Not matched yet';
    return current() ? whyWords(current()!.why, props.block.byName) : 'Nothing found';
  };
  const startPicking = () => {
    const at = current() ?? kept();
    setFile(at?.place.path ?? props.files[0] ?? '');
    setFirst(at?.place.line ? String(at.place.line) : '');
    setLast(at?.place.to ? String(at.place.to) : '');
    setPicking(true);
  };
  const savePicked = () => {
    const from = Number(first());
    const to = Number(last());
    const place: Place = {
      path: file().trim(),
      line: Number.isFinite(from) && from > 0 ? from : 1,
      to: Number.isFinite(to) && to > from ? to : null,
    };
    const { act, save } = props;
    void act(() => save({ place, why: 'picked' })).then(() => setPicking(false));
  };
  const Excerpt = (one: { found: Found }) => (
    <Show when={one.found.excerpt.length > 0}>
      <pre class="plan-excerpt" aria-label={`The code at ${placeWords(one.found.place)}`}>
        <For each={one.found.excerpt}>
          {([n, text]) => (
            <span>
              <b>{n}</b>
              {text}
              {'\n'}
            </span>
          )}
        </For>
      </pre>
    </Show>
  );
  const PlaceLink = (one: { found: Found }) => (
    <p class="plan-match-place">
      <a
        class="plan-file"
        href="#"
        onClick={(event) => {
          event.preventDefault();
          props.open(one.found.place);
        }}
      >
        {placeWords(one.found.place)}
      </a>
      <Show when={one.found.name}>
        <span class="m"> · {one.found.name}</span>
      </Show>
    </p>
  );

  return (
    <section class="plan-match-card" aria-label={`Where “${props.block.text}” is in the code`}>
      <div class="plan-match-head">
        <h3>
          <Show when={props.number}>
            <span class="plan-num">{props.number}</span>
          </Show>
          {props.block.text}
        </h3>
        <span class="plan-match-tag" classList={{ in: tag() === 'In the code' }}>
          {tag()}
        </span>
      </div>

      <Show when={kept()}>
        {(at) => (
          <>
            <PlaceLink found={at()} />
            <p class="fine">{whyExplained(at().why, props.block.byName)}</p>
            <Excerpt found={at()} />
          </>
        )}
      </Show>
      <Show when={code() && !code()!.place}>
        <p class="fine">You said it is not in the code yet.</p>
      </Show>
      <Show when={!kept() && !(code() && !code()!.place) && current()}>
        {(at) => (
          <>
            <PlaceLink found={at()} />
            <p class="fine">
              {whyExplained(at().why, props.block.byName)}
              {at().changed ? ' This task changed these lines.' : ''}
            </p>
            <Excerpt found={at()} />
          </>
        )}
      </Show>
      <Show when={!kept() && !code() && props.found !== undefined && !current()}>
        <p class="fine">
          No definition in the files this task changed or the plan names is called or holds what the block says.
        </p>
      </Show>
      <Show when={!picking() && proposals().length > 1 && !kept() && !code()}>
        <div class="plan-match-also" role="group" aria-label="Other places">
          <span class="fine">Also</span>
          <For each={proposals()}>
            {(one, index) => (
              <Show when={index() !== shown()}>
                <button type="button" class="btn tiny ghost" onClick={() => setShown(index())}>
                  {placeWords(one.place)}
                  {` · ${whyWords(one.why, props.block.byName).toLowerCase()}`}
                </button>
              </Show>
            )}
          </For>
        </div>
      </Show>

      <Show when={picking()}>
        <div class="plan-match-pick" role="group" aria-label="Another place">
          <label>
            File
            <input
              class="field"
              list={`plan-files-${props.block.id}`}
              value={file()}
              onInput={(event) => setFile(event.currentTarget.value)}
            />
            <datalist id={`plan-files-${props.block.id}`}>
              <For each={props.files}>{(path) => <option value={path} />}</For>
            </datalist>
          </label>
          <label>
            First line
            <input
              class="field"
              inputmode="numeric"
              value={first()}
              onInput={(event) => setFirst(event.currentTarget.value)}
            />
          </label>
          <label>
            Last line
            <input
              class="field"
              inputmode="numeric"
              value={last()}
              onInput={(event) => setLast(event.currentTarget.value)}
            />
          </label>
          <div class="plan-actions">
            <button type="button" class="btn primary" disabled={!file().trim()} onClick={savePicked}>
              Save the place
            </button>
            <button type="button" class="btn ghost" onClick={() => setPicking(false)}>
              Cancel
            </button>
          </div>
        </div>
      </Show>

      <Show when={!picking()}>
        <div class="plan-actions">
          <Show when={!kept() && !code() && current()}>
            <button
              type="button"
              class="btn primary"
              onClick={() => {
                const { act, save } = props;
                const at = current()!;
                void act(() => save({ place: at.place, why: at.why, name: at.name }));
              }}
            >
              Yes, this is it
            </button>
          </Show>
          <button type="button" class="btn" onClick={startPicking}>
            {kept() || code() ? 'Change' : 'Pick another place'}
          </button>
          <Show when={!(code() && !code()!.place)}>
            <button
              type="button"
              class="btn ghost"
              onClick={() => {
                const { act, save } = props;
                void act(() => save({ place: null }));
              }}
            >
              Not in the code yet
            </button>
          </Show>
          <Show when={code()}>
            <button
              type="button"
              class="btn ghost"
              onClick={() => {
                const { act, save } = props;
                void act(() => save('clear'));
              }}
            >
              Forget what I said
            </button>
          </Show>
        </div>
      </Show>
    </section>
  );
}

// ----- a race on the plan -----

/**
 * Picks the agents of a race on the plan, the whole chart or the blocks picked, and starts it. The
 * race is the app's own: each agent gets a task of its own, in its own copy of the project's code.
 */
export function RacePicker(props: {
  taskId: string;
  /** `null`: the whole chart. */
  blockIds: string[] | null;
  taskAgent: string;
  onClose: () => void;
}): JSX.Element {
  const available = () => app.agents.filter((agent) => agent.available && agent.speaks !== 'terminal');
  // The task's agent is in at once; the others are ticked by hand, since some cost money.
  const [ticked, setTicked] = createSignal<string[]>(
    // eslint-disable-next-line solid/reactivity -- the agent the picker opens with; ticking changes it afterwards
    available().some((agent) => agent.id === props.taskAgent) ? [props.taskAgent] : [],
  );
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const tick = (id: string, on: boolean) => setTicked(on ? [...ticked(), id] : ticked().filter((one) => one !== id));
  const what = () =>
    props.blockIds
      ? `the ${props.blockIds.length === 1 ? 'block' : `${props.blockIds.length} blocks`} picked`
      : 'the chart';
  const start = async () => {
    if (ticked().length < 2 || ticked().length > 4) {
      setProblem(ticked().length < 2 ? 'Tick at least two agents for a race.' : 'A race takes four agents at most.');
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const { projectId, text } = await raceText(props.taskId, props.blockIds);
      const started = await startRace(projectId, ticked(), text);
      const note = failedNote(started);
      if (started.race) {
        setRaceNotice(started.race.id, note);
        props.onClose();
        go(taskHref(started.tasks[0]!.id, RACE_VIEW));
      } else {
        setProblem(note);
      }
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="plan-race" aria-label={`Race agents on ${what()}`}>
      <h3>Race agents on {what()}</h3>
      <div class="race-ticks" role="group" aria-label="Agents in the race">
        <For each={available()}>
          {(agent) => (
            <label class="race-tick">
              <input
                type="checkbox"
                checked={ticked().includes(agent.id)}
                onChange={(event) => tick(agent.id, event.currentTarget.checked)}
              />
              <Chip agentId={agent.id} short={agent.short} />
              {agent.name}
            </label>
          )}
        </For>
      </div>
      <p class="fine">
        Each agent builds {what()} in its own copy of the project’s code, as it is checked out, without this task’s
        changes. You compare what they did and pick one result.
      </p>
      <Show when={problem()}>
        <p class="notice danger" role="alert">
          {problem()}
        </p>
      </Show>
      <div class="plan-actions">
        <button type="button" class="btn primary" disabled={busy()} onClick={() => void start()}>
          {busy() ? 'Starting' : 'Start the race'}
        </button>
        <button type="button" class="btn ghost" onClick={() => props.onClose()}>
          Cancel
        </button>
      </div>
    </section>
  );
}
