import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from 'solid-js';
import { layoutFlowColumns, type Flow, type FlowArrow, type FlowNode } from '../core/flow';
import { layoutGraph, type GraphNode } from '../core/graph';
import { arrange, openMenuAt, type MenuItem } from '../core/menu';
import type { AgentDef, CodeMap, MapCenter, MapFailing, MapGraph, MapNode, MapStepFacts } from '../core/store';

/**
 * The parts of the Map view: the frame a picture is drawn in, the flow by file, the pictures of
 * dependencies and calls, and the panel that says what a picked box is and what can be done with it.
 */

const baseName = (path: string) => path.split('/').pop() ?? path;
/** The folder of a path with its slash, or '' at the top. */
export const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '');
export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** A picture is never shrunk below this: smaller letters cannot be read. Past it, the picture is dragged. */
const SMALLEST = 0.6;
/** A picture taller than this is dragged up and down inside its card. */
const TALLEST = 480;

/** The lines between the boxes of a picture, with an arrowhead at each end. */
export function Lines(props: { width: number; height: number; paths: string[] }): JSX.Element {
  const head = createUniqueId();
  return (
    <svg
      class="map-lines"
      width={props.width}
      height={props.height}
      viewBox={`0 0 ${props.width} ${props.height}`}
      aria-hidden="true"
    >
      <defs>
        <marker id={head} orient="auto" markerWidth="5" markerHeight="5" refX="2" refY="2" overflow="visible">
          <path d="M0 0 L4 2 L0 4 Z" />
        </marker>
      </defs>
      <For each={props.paths}>{(d) => <path d={d} marker-end={`url(#${head})`} />}</For>
    </svg>
  );
}

/**
 * The frame a picture is drawn in. A picture wider than its card is shrunk to
 * fit; one that would get too small, or is very tall, is dragged instead. The
 * card never gets a scroll bar of its own.
 */
export function Stage(props: {
  width: number;
  height: number;
  label: string;
  /** How tall the frame may get before the picture is dragged up and down in it. */
  tallest?: number;
  /** Told how wide the frame is, so the picture can be laid out for it. */
  onRoom?: (room: number) => void;
  children: JSX.Element;
}): JSX.Element {
  let frame!: HTMLDivElement;
  const [room, setRoom] = createSignal(0);
  const [shift, setShift] = createSignal({ x: 0, y: 0 });
  const tallest = () => props.tallest ?? TALLEST;

  const scale = () => (room() > 0 && props.width > room() ? Math.max(SMALLEST, room() / props.width) : 1);
  const shownHeight = () => Math.min(props.height * scale(), tallest());
  /** How far the picture can be dragged each way. */
  const slack = () => ({
    x: Math.max(0, props.width * scale() - room()),
    y: Math.max(0, props.height * scale() - tallest()),
  });
  const movable = () => room() > 0 && (slack().x > 0.5 || slack().y > 0.5);
  const within = (x: number, y: number) => ({
    x: Math.min(0, Math.max(-slack().x, x)),
    y: Math.min(0, Math.max(-slack().y, y)),
  });

  // A card that grows or a picture that changes must not leave the picture dragged out of sight.
  createEffect(() => {
    const now = shift();
    const kept = within(now.x, now.y);
    if (kept.x !== now.x || kept.y !== now.y) setShift(kept);
  });

  let drag: { x: number; y: number; from: { x: number; y: number }; moved: boolean } | null = null;
  let justDragged = false;
  const down = (event: PointerEvent) => {
    if (!movable() || event.button !== 0) return;
    drag = { x: event.clientX, y: event.clientY, from: shift(), moved: false };
  };
  const move = (event: PointerEvent) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    // A few pixels of wobble are still a click.
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      frame.setPointerCapture(event.pointerId);
    }
    setShift(within(drag.from.x + dx, drag.from.y + dy));
  };
  const up = () => {
    if (drag?.moved) {
      justDragged = true;
      setTimeout(() => (justDragged = false), 0);
    }
    drag = null;
  };

  onMount(() => {
    const measure = () => {
      const width = frame.clientWidth;
      if (width === room()) return;
      setRoom(width);
      props.onRoom?.(width);
    };
    measure();
    // The picture is laid out again one frame later: changing what is being measured
    // in the same turn makes browsers report a loop.
    let waiting = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(waiting);
      waiting = requestAnimationFrame(measure);
    });
    observer.observe(frame);
    // A drag that ends on a box must not open it. Caught on the way down, before the box hears it.
    const swallow = (event: MouseEvent) => {
      if (!justDragged) return;
      event.stopPropagation();
      event.preventDefault();
    };
    frame.addEventListener('click', swallow, true);
    onCleanup(() => {
      cancelAnimationFrame(waiting);
      observer.disconnect();
      frame.removeEventListener('click', swallow, true);
    });
  });

  /** A box reached with the keyboard is brought into view, as a drag would. */
  const reveal = (event: FocusEvent) => {
    // A browser scrolls even a frame without scroll bars to show what got the focus. The picture moves instead.
    frame.scrollLeft = 0;
    frame.scrollTop = 0;
    const box = event.target as HTMLElement;
    if (!movable() || !box.dataset.box) return;
    // Where the box stands in the frame now, as drawn: a box inside a column or a group has its
    // offsets counted from that, not from the picture, so they cannot say where it is.
    const at = frame.getBoundingClientRect();
    const drawn = box.getBoundingClientRect();
    const left = drawn.left - at.left - frame.clientLeft;
    const top = drawn.top - at.top - frame.clientTop;
    const right = left + drawn.width;
    const bottom = top + drawn.height;
    const was = shift();
    let { x, y } = was;
    if (right > room()) x = was.x - (right - room()) - 8;
    if (left + (x - was.x) < 0) x = was.x - left + 8;
    if (bottom > shownHeight()) y = was.y - (bottom - shownHeight()) - 8;
    if (top + (y - was.y) < 0) y = was.y - top + 8;
    setShift(within(x, y));
  };

  return (
    <>
      <div
        class="map-stage"
        classList={{ movable: movable() }}
        ref={frame}
        style={{ height: `${shownHeight()}px` }}
        role="group"
        aria-label={props.label}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onFocusIn={reveal}
        onScroll={() => {
          // Nothing scrolls here: the picture is moved, and only by a drag or the keyboard.
          frame.scrollLeft = 0;
          frame.scrollTop = 0;
        }}
      >
        <div
          class="map-canvas"
          style={{
            width: `${props.width}px`,
            height: `${props.height}px`,
            transform: `translate(${shift().x}px, ${shift().y}px) scale(${scale()})`,
          }}
        >
          {props.children}
        </div>
      </div>
      <Show when={movable()}>
        <span class="fine">The picture is larger than this card. Drag it to see the rest.</span>
      </Show>
    </>
  );
}

// ----- what the view shares with its parts -----

export type Tab = 'modules' | 'flow' | 'deps' | 'calls';

/** What is picked: a file or one of its definitions, a package, a step of the flow, or a box of a picture. */
export type MapPick =
  | { kind: 'file'; path: string }
  | { kind: 'def'; path: string; name: string }
  | { kind: 'package'; name: string }
  | { kind: 'step'; id: string }
  | { kind: 'node'; graph: 'deps' | 'calls'; id: string };

/** A step of the drawn flow, with what the core knows of its place and its number on the main path. */
export type FlowStep = { node: FlowNode; facts: MapStepFacts | null; number: number | null };

/** Shows the menu of a place in the code that a part of the map stands for: it opens in the editor, its path is copied. */
export type PlaceMenu = (event: MouseEvent, path: string, line?: number) => void;

export type MapCtx = {
  map: () => CodeMap;
  center: () => MapCenter | null;
  picked: () => MapPick | null;
  pick: (next: MapPick | null) => void;
  /**
   * The numbers of the steps of the main path at a place: in a definition (by name), outside every
   * definition (null), or anywhere in the file (left out).
   */
  numbers: (path: string, def?: string | null) => number[];
  open: (path: string, line?: number) => void;
  menu: PlaceMenu;
  centerOn: (path: string, symbol: string | null, tab?: Tab) => void;
  showChecks: () => void;
  agentName: () => string;
  canSend: () => boolean;
  sending: () => boolean;
  send: (text: string) => void;
  others: () => AgentDef[];
  sendOther: (agentId: string, text: string, writes: boolean) => void;
  showUnchanged: () => boolean;
  /** The steps of the drawn flow of the centre, in the order it was written. Empty when none is drawn. */
  steps: () => FlowStep[];
  /** The failing tests the steps' facts name. */
  stepFailing: () => MapFailing[];
  /** The arrows of the drawn flow. */
  arrows: () => FlowArrow[];
};

/** The number of a step, as the design draws it: a small round badge. */
export function Badge(props: { number: number; failing?: boolean }): JSX.Element {
  return (
    <span class="map-no" classList={{ failing: props.failing }} aria-hidden="true">
      {props.number}
    </span>
  );
}

/** "+18 −4", "new +120", or nothing when git does not count the lines. */
export function countsOf(item: { new: boolean; added: number | null; removed: number | null }): string {
  if (item.added === null) return item.new ? 'new' : '';
  if (item.new) return `new +${item.added}`;
  return item.removed ? `+${item.added} −${item.removed}` : `+${item.added}`;
}

/**
 * "Ask agent to …" with a ▾ beside it for the other agents, as Checks does it. The task's agent
 * gets the message in its conversation; another agent gets it in a new chat of this task.
 */
export function AskSplit(props: {
  ctx: MapCtx;
  /** "explain these changes" */
  what: string;
  text: () => string;
  /** The other agent may change files: what is asked is a fix. */
  writes?: boolean;
  primary?: boolean;
  wide?: boolean;
}): JSX.Element {
  const busy = () => !props.ctx.canSend() || props.ctx.sending();
  const title = () =>
    props.ctx.canSend()
      ? `${props.ctx.agentName()}, the agent of this task, gets the message`
      : `Wait until ${props.ctx.agentName()} has finished its turn`;
  const otherMenu = (event: MouseEvent) => {
    const button = event.currentTarget as HTMLElement;
    const box = button.getBoundingClientRect();
    const items: MenuItem[] = props.ctx.others().map((agent) => ({
      group: 'agent',
      label: props.writes
        ? `Ask ${agent.name} to ${props.what}, in a new chat that may change files`
        : `Ask ${agent.name} to ${props.what}, in a new chat`,
      disabled: props.ctx.sending() ? 'Wait for what was asked to be sent.' : undefined,
      run: () => props.ctx.sendOther(agent.id, props.text(), props.writes ?? false),
    }));
    openMenuAt({
      x: Math.max(8, box.right - 340),
      y: box.bottom + 4,
      rows: arrange(items),
      label: `Ask another agent to ${props.what}`,
      byKeys: event.detail === 0,
      opener: button,
    });
  };
  return (
    <span class="split-button map-split" classList={{ wide: props.wide }}>
      <button
        type="button"
        class="btn small"
        classList={{ primary: props.primary }}
        disabled={busy()}
        title={title()}
        onClick={() => props.ctx.send(props.text())}
      >
        Ask agent to {props.what}
      </button>
      <Show when={props.ctx.others().length > 0}>
        <button
          type="button"
          class="btn small split-more"
          classList={{ primary: props.primary }}
          aria-label={`Ask another agent to ${props.what}`}
          aria-haspopup="menu"
          disabled={props.ctx.sending()}
          onClick={otherMenu}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.8" />
          </svg>
        </button>
      </Show>
    </span>
  );
}

/** What the marks of the map mean. */
export function Marks(props: { path: string | null; flow: boolean }): JSX.Element {
  return (
    <section class="map-marks" aria-label="Marks">
      <h3 class="map-kicker">Marks</h3>
      <ul>
        <li>
          <span class="map-dot" aria-hidden="true" />
          Changed in this task
        </li>
        <li>
          <span class="map-fail-sign" aria-hidden="true">
            !
          </span>
          A check fails here
        </li>
        <li>
          <span class="map-ring" aria-hidden="true" />
          Changed by you, not committed
        </li>
        <li>
          <span class="map-dash" aria-hidden="true" />
          Another project or package
        </li>
        <Show when={props.path}>
          <li>
            <Badge number={4} />A stop on the path of {props.path}
          </li>
        </Show>
        <Show when={props.flow}>
          <li>
            <span class="map-ask-sign" aria-hidden="true" />A question: the flow splits
          </li>
        </Show>
        <Show when={!props.flow}>
          <li class="map-marks-grey">Grey: not changed, shown around it</li>
        </Show>
      </ul>
    </section>
  );
}

// ----- the flow, by file -----

/** The words of a step's line under its text: where it is, and what is wrong there. */
function whereWords(step: FlowStep): string {
  const facts = step.facts;
  if (!step.node.path) return '';
  if (!facts) return `line ${step.node.line}`;
  if (facts.project) return `in ${facts.project}, line ${step.node.line}`;
  if (!facts.here) return 'not found in this project';
  const fails = facts.failing.length;
  return `line ${step.node.line}${fails === 1 ? ' · a test fails' : fails > 1 ? ` · ${fails} tests fail` : ''}`;
}

/** Whether a step is something the task changed: what the core knows of its line, else what the agent said. */
export const stepChanged = (step: FlowStep) => (step.facts?.here ? step.facts.changed : step.node.changed);

/** The chart of the flow with a column for each file its steps name. A step is picked; the panel acts on it. */
export function FlowByFile(props: { ctx: MapCtx; flow: Flow; label: string; tallest: number }): JSX.Element {
  const byId = createMemo(() => new Map(props.ctx.steps().map((step) => [step.node.id, step])));
  const stepOf = (id: string) =>
    byId().get(id) ?? { node: props.flow.nodes.find((n) => n.id === id)!, facts: null, number: null };
  /** A step's column: its file here, its project's file, or none. */
  const columnOf = (node: FlowNode) => {
    const facts = byId().get(node.id)?.facts;
    if (!node.path) return null;
    if (facts?.project) return `${facts.project}:${facts.path}`;
    return facts?.path ?? node.path;
  };
  const layout = createMemo(() => layoutFlowColumns(props.flow, columnOf));
  /** The head of a column: the folder and the file, or the other project. */
  const head = (key: string) => {
    const step = props.ctx.steps().find((one) => one.node.path && columnOf(one.node) === key);
    const facts = step?.facts;
    if (!key) return { folder: '', name: 'No file named', other: false, missing: false, path: '' };
    if (facts?.project) {
      return { folder: `${facts.project} · another project`, name: facts.path, other: true, missing: false, path: '' };
    }
    const path = facts?.path ?? key;
    const missing = facts ? !facts.here : false;
    return {
      folder: missing ? 'not found in this project' : folderOf(path),
      name: baseName(path),
      other: false,
      missing,
      path,
    };
  };
  const yoursIn = (path: string) => props.ctx.map().tree.some((file) => file.path === path && file.yours);
  /** Where a step leads, in words, for someone who cannot see the arrows. */
  const leadsTo = (id: string) => {
    const next = props.flow.arrows
      .filter((arrow) => arrow.from === id)
      .map((arrow) => {
        const text = props.flow.nodes.find((node) => node.id === arrow.to)?.text ?? '';
        return arrow.label ? `${arrow.label}: ${text}` : text;
      });
    const said = next.join('; ');
    return next.length > 0 ? ` Then ${said}${/[.?!]$/.test(said) ? '' : '.'}` : '';
  };
  const nameOf = (id: string) => {
    const step = stepOf(id);
    const parts: string[] = [];
    if (step.number !== null) parts.push(`step ${step.number}`);
    if (stepChanged(step)) parts.push('changed in this task');
    const fails = step.facts?.failing.length ?? 0;
    if (fails > 0) parts.push(fails === 1 ? 'a test fails here' : `${fails} tests fail here`);
    const marks = parts.length > 0 ? `, ${parts.join(', ')}` : '';
    const stop = /[.?!]$/.test(step.node.text + marks) ? '' : '.';
    return `${step.node.text}${marks}${stop}${leadsTo(id)}`;
  };
  const picked = (id: string) => {
    const now = props.ctx.picked();
    return now?.kind === 'step' && now.id === id;
  };
  return (
    <div class="map-fchart">
      <Stage width={layout().width} height={layout().height} label={props.label} tallest={props.tallest}>
        <For each={layout().columns}>
          {(column) => (
            <div
              class="map-fcol"
              classList={{ other: head(column.key).other || head(column.key).missing, loose: !column.key }}
              style={{ left: `${column.x}px`, width: `${column.w}px`, height: `${layout().height}px` }}
              aria-hidden="true"
            >
              <span class="map-fcol-folder">{head(column.key).folder}</span>
              <span class="map-fcol-name">
                {head(column.key).name}
                <Show when={head(column.key).path && yoursIn(head(column.key).path)}>
                  <span class="map-ring" />
                </Show>
              </span>
            </div>
          )}
        </For>
        <Lines width={layout().width} height={layout().height} paths={layout().lines.map((line) => line.d)} />
        <For each={layout().lines.filter((line) => line.label)}>
          {(line) => (
            <span
              class="map-flow-label"
              classList={{ over: line.anchor === 'middle' }}
              style={{ left: `${line.lx}px`, top: `${line.ly}px` }}
              aria-hidden="true"
            >
              {line.label}
            </span>
          )}
        </For>
        <For each={layout().boxes}>
          {(box) => (
            <button
              type="button"
              class="map-step"
              classList={{
                ask: box.kind === 'ask',
                changed: stepChanged(stepOf(box.id)),
                failing: (stepOf(box.id).facts?.failing.length ?? 0) > 0,
                other: !!stepOf(box.id).facts && !stepOf(box.id).facts!.here,
                off: box.number === null,
                picked: picked(box.id),
              }}
              data-box="true"
              style={{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` }}
              aria-label={nameOf(box.id)}
              aria-pressed={picked(box.id)}
              onClick={() => props.ctx.pick({ kind: 'step', id: box.id })}
              onContextMenu={(event) => {
                const facts = stepOf(box.id).facts;
                if (facts?.here) props.ctx.menu(event, facts.path, box.line ?? undefined);
              }}
            >
              <Show when={box.number}>
                {(number) => <Badge number={number()} failing={(stepOf(box.id).facts?.failing.length ?? 0) > 0} />}
              </Show>
              <span class="map-step-text">
                <Show when={box.kind === 'ask'}>
                  <span class="map-diamond" aria-hidden="true" />
                </Show>
                {box.text}
              </span>
              <Show when={box.path}>
                <span class="map-step-where" aria-hidden="true">
                  <Show when={(stepOf(box.id).facts?.failing.length ?? 0) > 0}>
                    <span class="map-fail-sign">!</span>
                  </Show>
                  <Show when={(stepOf(box.id).facts?.failing.length ?? 0) === 0 && stepChanged(stepOf(box.id))}>
                    <span class="map-dot" />
                  </Show>
                  {whereWords(stepOf(box.id))}
                  <Show when={stepOf(box.id).facts?.yours}>
                    <span class="map-ring" />
                  </Show>
                </span>
              </Show>
            </button>
          )}
        </For>
      </Stage>
    </div>
  );
}

// ----- the pictures of dependencies and calls -----

/** How many lines of words a box of a picture shows. */
function boxLines(node: MapNode, graph: 'deps' | 'calls', centerDefs: number): number {
  let lines = 2;
  if (graph === 'deps' && node.layer < 0 && node.names.length > 0) lines++;
  if (graph === 'deps' && node.layer >= 0 && node.kind === 'file') lines++;
  if (graph === 'calls') lines++;
  if (node.failing.length > 0 || node.covering.length > 0) lines++;
  if (node.layer === 0 && graph === 'deps') lines += centerDefs > 0 ? centerDefs + 1 : 0;
  return lines;
}

/** How wide a box of each column may get, as the design draws them. */
const WIDEST: Record<number, number> = { [-1]: 240, 0: 240, 1: 220, 2: 180 };

/** The words over each column of a picture. */
function headOf(graph: 'deps' | 'calls', layer: number, count: number): string {
  if (graph === 'deps') {
    if (layer < 0) return `Needed by · ${plural(count, 'file')}`;
    if (layer === 0) return 'This file';
    return layer === 1 ? `Needs · ${count}` : `They need · ${count}`;
  }
  if (layer < 0) return `Called by · ${count}`;
  if (layer === 0) return count > 1 ? 'These functions' : 'This function';
  return layer === 1 ? `Calls · ${count}` : `They call · ${count}`;
}

/** The marks of a box in words, for its name and for its line of marks. */
export function marksOf(item: {
  changed: boolean;
  new: boolean;
  yours: boolean;
  failing: number[];
  covering?: number[];
}) {
  const words: string[] = [];
  if (item.new) words.push('new in this task');
  else if (item.changed) words.push('changed in this task');
  if (item.failing.length > 0) {
    words.push(item.failing.length === 1 ? 'a test fails here' : `${item.failing.length} tests fail here`);
  } else if ((item.covering?.length ?? 0) > 0) {
    words.push(item.covering!.length === 1 ? 'a test of it fails' : `${item.covering!.length} tests of it fail`);
  }
  if (item.yours) words.push('changed by you, not committed');
  return words;
}

/**
 * Which boxes stay when the files the task did not change are left out: what is tied to the centre
 * through changed ones. `away` says how many were left out for that.
 */
export function keptOf(graph: MapGraph, all: boolean): MapGraph & { away: number } {
  if (all) return { ...graph, away: 0 };
  const stays = (node: MapNode) => node.layer === 0 || node.changed || node.kind === 'package' || node.kind === 'other';
  const kept = new Set(graph.nodes.filter(stays).map((node) => node.id));
  const edges = graph.edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to));
  // A box whose way to the centre went through a box left out goes too.
  const reached = new Set(graph.nodes.filter((node) => node.layer === 0).map((node) => node.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const edge of edges) {
      for (const [a, b] of [
        [edge.from, edge.to],
        [edge.to, edge.from],
      ]) {
        if (reached.has(a) && !reached.has(b)) {
          reached.add(b);
          grew = true;
        }
      }
    }
  }
  const nodes = graph.nodes.filter((node) => reached.has(node.id));
  return {
    nodes,
    edges: edges.filter((edge) => reached.has(edge.from) && reached.has(edge.to)),
    hidden: graph.hidden,
    away: graph.nodes.length - nodes.length,
  };
}

/** A picture of dependencies or of calls: columns of boxes around the centre, with what each box is. */
export function GraphPicture(props: {
  ctx: MapCtx;
  graph: MapGraph;
  which: 'deps' | 'calls';
  label: string;
  tallest: number;
}): JSX.Element {
  // Until the card is measured, the width the design draws for.
  const [room, setRoom] = createSignal(760);
  /** The changed definitions of the centre's file, which its box lists in Dependencies. */
  const centerDefs = createMemo(() => {
    const at = props.ctx.center();
    if (props.which !== 'deps' || !at) return [];
    const file = props.ctx.map().tree.find((one) => one.path === at.path);
    return (file?.defs ?? []).filter((def) => def.changed).slice(0, 4);
  });
  const placeOf = (id: string) => layout().boxes.find((box) => box.id === id);
  const count = (layer: number) => props.graph.nodes.filter((node) => node.layer === layer).length;
  const picked = (id: string) => {
    const now = props.ctx.picked();
    return now?.kind === 'node' && now.graph === props.which && now.id === id;
  };
  const numbersOf = (node: MapNode) => {
    if (!node.path || (node.kind !== 'file' && node.kind !== 'function')) return [];
    if (node.kind === 'file') return props.ctx.numbers(node.path);
    return props.ctx.numbers(node.path, node.id.slice(node.id.indexOf('#') + 1));
  };
  /** What stands under the name: the folder, the file and line, or what the box is. */
  const second = (node: MapNode) => {
    if (props.which === 'calls' && (node.kind === 'package' || node.kind === 'other') && node.via) {
      return `${baseName(node.via.path)}, line ${node.via.line}`;
    }
    if (node.kind === 'package') return 'package';
    if (node.kind === 'other') return 'the map cannot tell where it leads';
    if (node.kind === 'file') return folderOf(node.path ?? '') || './';
    const line = node.layer < 0 ? null : node.line;
    return line ? `${baseName(node.path ?? '')}, line ${line}` : baseName(node.path ?? '');
  };
  /** The line that says how it is tied to the centre, or how it stands. */
  const third = (node: MapNode): string | null => {
    if (props.which === 'deps') {
      if (node.layer < 0) return node.names.length > 0 ? `uses ${node.names.join(', ')}` : null;
      if (node.kind !== 'file') return null;
      return node.new ? 'New in this task' : node.changed ? 'Changed in this task' : 'not changed';
    }
    if (node.layer < 0) {
      const at = node.via?.line ?? node.line;
      if (node.kind === 'file') return `uses it on line ${at}`;
      return `${node.defKind ?? 'function'} · calls it on line ${at}`;
    }
    if (node.kind === 'package') return 'from a package';
    if (node.kind === 'other') return 'not found in the project';
    return node.new ? 'New in this task' : node.changed ? 'Changed in this task' : 'not changed';
  };
  const fourth = (node: MapNode) => {
    const words: string[] = [];
    if (node.failing.length > 0) {
      words.push(node.failing.length === 1 ? 'a test fails here' : `${node.failing.length} tests fail here`);
    } else if (node.covering.length > 0) {
      words.push(node.covering.length === 1 ? 'a test of it fails' : `${node.covering.length} tests of it fail`);
    }
    return words;
  };
  /**
   * How large a box is: as wide as its longest line needs, up to what its column allows, and as tall
   * as its lines. Letters of the names are 7.2 wide, of the small mono lines 6.6, of the words 6.3.
   */
  const sizeOf = (node: GraphNode) => {
    const full = props.graph.nodes.find((one) => one.id === node.id)!;
    const widest = WIDEST[Math.max(-1, Math.min(2, node.layer))];
    const tag =
      numbersOf(full).length * 22 +
      (full.kind === 'file' ? countsOf(full).length * 6.3 + 8 : 0) +
      (full.yours ? 16 : 0);
    const lines = [
      full.label.length * 7.2 + tag,
      second(full).length * 6.6,
      (third(full)?.length ?? 0) * 6.3 + 14,
      fourth(full).join(' · ').length * 6.3 + 36,
    ];
    const w = Math.min(widest, Math.max(150, Math.round(Math.max(...lines)) + 26));
    return { w, h: 20 + 17 * boxLines(full, props.which, centerDefs().length) };
  };
  // Columns are kept while they need no more shrinking than this; then the picture turns to run down.
  const layout = createMemo(() => {
    const wide = layoutGraph(props.graph.nodes, props.graph.edges, Infinity, sizeOf);
    if (wide.width * 0.8 <= room()) return wide;
    return layoutGraph(props.graph.nodes, props.graph.edges, room(), sizeOf);
  });
  /** What a box is called for someone who cannot see it: its name, what marks it, and how it is tied in. */
  const nameOf = (node: MapNode) => {
    const label = (id: string) => props.graph.nodes.find((other) => other.id === id)?.label ?? '';
    const parts = [node.label, ...marksOf(node)];
    if (node.kind === 'package') parts.push('external package');
    const numbers = numbersOf(node);
    if (numbers.length > 0) parts.push(`step ${numbers.join(' and ')} of the path`);
    const verbs =
      props.which === 'deps' ? { before: 'needs', after: 'needed by' } : { before: 'uses', after: 'used by' };
    const from = props.graph.edges.filter((edge) => edge.to === node.id).map((edge) => label(edge.from));
    const to = props.graph.edges.filter((edge) => edge.from === node.id).map((edge) => label(edge.to));
    if (node.layer < 0 && to.length > 0) parts.push(`${verbs.before} ${to.join(' and ')}`);
    if (node.layer > 0 && from.length > 0) parts.push(`${verbs.after} ${from.join(' and ')}`);
    return parts.join(', ');
  };
  return (
    <Stage width={layout().width} height={layout().height} label={props.label} tallest={props.tallest} onRoom={setRoom}>
      <For each={layout().layers}>
        {(head) => (
          <span class="map-col-head" style={{ left: `${head.x}px`, top: `${head.y}px` }} aria-hidden="true">
            {headOf(props.which, head.layer, count(head.layer))}
          </span>
        )}
      </For>
      <Lines width={layout().width} height={layout().height} paths={layout().lines} />
      <For each={props.graph.nodes}>
        {(node) => (
          <Show when={placeOf(node.id)}>
            {(box) => (
              <button
                type="button"
                class="map-node"
                classList={{
                  changed: node.changed,
                  package: node.kind === 'package' || node.kind === 'other',
                  failing: node.failing.length > 0,
                  grey: !node.changed && node.layer !== 0 && node.kind !== 'package' && node.kind !== 'other',
                  centre: node.layer === 0,
                  picked: picked(node.id),
                }}
                data-box="true"
                data-layer={node.layer}
                style={{ left: `${box().x}px`, top: `${box().y}px`, width: `${box().w}px`, height: `${box().h}px` }}
                title={node.title}
                aria-label={nameOf(node)}
                aria-pressed={picked(node.id)}
                onClick={() => props.ctx.pick({ kind: 'node', graph: props.which, id: node.id })}
                onContextMenu={(event) => node.path && props.ctx.menu(event, node.path, node.line ?? undefined)}
              >
                <span class="map-node-name">
                  <span class="map-node-label">{node.label}</span>
                  <For each={numbersOf(node)}>
                    {(number) => <Badge number={number} failing={node.failing.length > 0} />}
                  </For>
                  <Show when={numbersOf(node).length === 0 && node.kind === 'file' && countsOf(node)}>
                    <span class="map-tag">{countsOf(node)}</span>
                  </Show>
                  <Show when={node.yours}>
                    <span class="map-ring" />
                  </Show>
                </span>
                <span class="map-node-where">{second(node)}</span>
                <Show when={third(node)}>
                  {(words) => (
                    <span class="map-node-line">
                      <Show when={node.changed && (props.which === 'calls' ? node.layer >= 0 : node.layer >= 0)}>
                        <span class="map-dot" />
                      </Show>
                      {words()}
                    </span>
                  )}
                </Show>
                <Show when={fourth(node).length > 0}>
                  <span class="map-node-line marks">
                    <span class="map-fail-sign">!</span>
                    {fourth(node).join(' · ')}
                  </span>
                </Show>
                <Show when={node.layer === 0 && centerDefs().length > 0}>
                  <span class="map-node-defs">
                    <For each={centerDefs()}>
                      {(def) => (
                        <span class="map-node-def">
                          <For each={props.ctx.numbers(node.path ?? '', def.name)}>
                            {(number) => <Badge number={number} failing={def.failing.length > 0} />}
                          </For>
                          {def.name}
                        </span>
                      )}
                    </For>
                  </span>
                </Show>
              </button>
            )}
          </Show>
        )}
      </For>
    </Stage>
  );
}

// ----- the panel of what is picked -----

/** A section of the panel: words over names, or over lines of code. */
type Section = { title: string; names?: string[]; code?: { line: number; text: string }[]; text?: string };
type Mark = { kind: 'changed' | 'fail' | 'yours' | 'other' | 'since' | 'grey' | 'path'; text: string; number?: number };
type Shown = {
  kicker: string;
  title: string;
  where: string[];
  marks: Mark[];
  failing: MapFailing[];
  sections: Section[];
  buttons: { label: string; run: () => void }[];
  /** What "Ask agent to …" asks about it: what it is called in the message, and where. */
  about: { name: string; path: string } | null;
  foot: string | null;
};

/** "`applyFieldErrors` in `src/a.ts`", as a message names something of the code. */
const named = (name: string, path: string) => (name === baseName(path) ? `\`${path}\`` : `\`${name}\` in \`${path}\``);

function fixText(about: { name: string; path: string }, failing: MapFailing[]): string {
  const lines = failing.map((test) => `- \`${test.test}\`, \`${test.path}\` line ${test.line}: ${test.message}`);
  return `Map, ${named(about.name, about.path)}\n\nThese tests fail here:\n${lines.join('\n')}\n\nFind out why and fix it.`;
}

function explainText(about: { name: string; path: string }): string {
  return `Map, ${named(about.name, about.path)}\n\nExplain what changed here.`;
}

/**
 * The panel beside a picture: what the picked thing is, what marks it, and buttons to act on it —
 * open it at its line, centre the map on it, show who calls it, open the failing tests, and ask an agent.
 */
export function PickPanel(props: { ctx: MapCtx; pathName: string | null }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the view hands its parts one context for as long as it lives
  const ctx = props.ctx;
  const failingOf = (list: number[], from: MapFailing[] = ctx.map().failing) =>
    list.map((index) => from[index]).filter((test): test is MapFailing => !!test);
  const changeMark = (item: { changed: boolean; new: boolean; added?: number | null; removed?: number | null }) => {
    const counts =
      item.added !== undefined && item.added !== null
        ? countsOf({ new: false, added: item.added, removed: item.removed ?? 0 })
        : '';
    if (item.new) return { kind: 'changed' as const, text: `New in this task${counts ? `, ${counts}` : ''}` };
    if (item.changed) return { kind: 'changed' as const, text: `Changed in this task${counts ? `, ${counts}` : ''}` };
    return { kind: 'grey' as const, text: 'Not changed in this task' };
  };
  const pathMark = (numbers: number[]): Mark[] =>
    numbers.length > 0 && props.pathName
      ? [{ kind: 'path', text: `Step ${numbers.join(' and ')} on the path of ${props.pathName}`, number: numbers[0] }]
      : [];
  const failMarks = (failing: number[], covering: number[] = []): Mark[] => {
    if (failing.length > 0)
      return [
        { kind: 'fail', text: failing.length === 1 ? 'A check fails here' : `${failing.length} tests fail here` },
      ];
    if (covering.length > 0) {
      return [
        {
          kind: 'fail',
          text: covering.length === 1 ? 'A test that imports it fails' : `${covering.length} tests that import it fail`,
        },
      ];
    }
    return [];
  };
  const yoursMark = (yours: boolean): Mark[] =>
    yours ? [{ kind: 'yours', text: 'Changed by you, not committed' }] : [];
  const checksButton = (failing: MapFailing[]) =>
    failing.length > 0 ? [{ label: 'Show the failing tests in Checks', run: ctx.showChecks }] : [];

  const shown = createMemo<Shown | null>(() => {
    const pick = ctx.picked();
    const map = ctx.map();
    if (!pick) return null;
    if (pick.kind === 'file') {
      const file = map.tree.find((one) => one.path === pick.path);
      if (!file) return null;
      const name = baseName(file.path);
      const failing = failingOf([...file.failing, ...file.covering]);
      return {
        kicker: 'Picked',
        title: name,
        where: [folderOf(file.path) || './'],
        marks: [
          changeMark(file),
          ...failMarks(file.failing, file.covering),
          ...yoursMark(file.yours),
          ...pathMark(ctx.numbers(file.path)),
        ],
        failing,
        sections: file.tests > 0 ? [{ title: 'Tests', text: `It declares ${plural(file.tests, 'test')}.` }] : [],
        buttons: [
          { label: `Open ${name}`, run: () => ctx.open(file.path) },
          ...(file.language ? [{ label: 'Center the map on it', run: () => ctx.centerOn(file.path, null) }] : []),
          ...(file.language ? [{ label: 'Show who needs it', run: () => ctx.centerOn(file.path, null, 'deps') }] : []),
          ...checksButton(failing),
        ],
        about: { name, path: file.path },
        foot: null,
      };
    }
    if (pick.kind === 'def') {
      const file = map.tree.find((one) => one.path === pick.path);
      const def = file?.defs.find((one) => one.name === pick.name);
      if (!file || !def) return null;
      const failing = failingOf(def.failing);
      return {
        kicker: 'Picked',
        title: def.name,
        where: [`${def.kind} in ${baseName(file.path)}, line ${def.line}`],
        marks: [
          changeMark({ changed: def.changed, new: file.new && def.changed }),
          ...failMarks(def.failing),
          ...yoursMark(def.yours),
          ...pathMark(ctx.numbers(file.path, def.name)),
        ],
        failing,
        sections: [],
        buttons: [
          { label: `Open ${def.name}, line ${def.line}`, run: () => ctx.open(file.path, def.line) },
          { label: 'Center the map on it', run: () => ctx.centerOn(file.path, def.name) },
          { label: 'Show who calls it', run: () => ctx.centerOn(file.path, def.name, 'calls') },
          ...checksButton(failing),
        ],
        about: { name: def.name, path: file.path },
        foot: null,
      };
    }
    if (pick.kind === 'package') {
      const found = map.packages.find((one) => one.name === pick.name);
      if (!found) return null;
      return {
        kicker: 'Picked',
        title: found.name,
        where: ['A package from outside the project'],
        marks: [{ kind: 'other', text: 'Another project or package' }],
        failing: [],
        sections: [
          ...(found.names.length > 0 ? [{ title: 'What the changed files take from it', names: found.names }] : []),
          { title: 'Imported by', names: found.users.map(baseName) },
        ],
        buttons: [
          {
            label: `Open the import, line ${found.via.line}`,
            run: () => ctx.open(found.via.path, found.via.line),
          },
        ],
        about: { name: found.name, path: found.via.path },
        foot: null,
      };
    }
    if (pick.kind === 'step') {
      const steps = ctx.steps();
      const step = steps.find((one) => one.node.id === pick.id);
      if (!step) return null;
      const facts = step.facts;
      const node = step.node;
      const where: string[] = [];
      const marks: Mark[] = [];
      const buttons: Shown['buttons'] = [];
      if (facts?.project) {
        where.push(`${facts.project} · another project`, facts.path);
        marks.push({ kind: 'other', text: 'In another project: the map does not open it' });
      } else if (facts && !facts.here) {
        where.push(node.path ?? '');
        marks.push({ kind: 'other', text: 'Not found in this project' });
      } else if (node.path) {
        const path = facts?.path ?? node.path;
        where.push(baseName(path), facts?.def ? `${facts.def.name}, line ${node.line}` : `line ${node.line}`);
        if (stepChanged(step)) marks.push(changeMark({ changed: true, new: facts?.new ?? false }));
        marks.push(...failMarks(facts?.failing ?? []), ...yoursMark(facts?.yours ?? false));
        if (facts?.since) marks.push({ kind: 'since', text: `${baseName(path)} changed since the flow was drawn` });
        const what = facts?.def?.name ?? baseName(path);
        buttons.push({ label: `Open ${what}, line ${node.line}`, run: () => ctx.open(path, node.line ?? undefined) });
        if (facts?.def) {
          const def = facts.def;
          buttons.push(
            { label: 'Show who calls it', run: () => ctx.centerOn(path, def.name, 'calls') },
            { label: 'Center the map on it', run: () => ctx.centerOn(path, def.name) },
          );
        }
      } else {
        where.push('The agent named no place for this step');
        if (node.changed) marks.push({ kind: 'changed', text: 'The agent says the task changed this' });
      }
      const failing = failingOf(facts?.failing ?? [], ctx.stepFailing());
      buttons.push(...checksButton(failing));
      // Where it comes from and where it leads, in words.
      const flowArrows = ctx.arrows();
      const into = flowArrows.filter((arrow) => arrow.to === node.id);
      const out = flowArrows.filter((arrow) => arrow.from === node.id);
      const nameOfStep = (id: string) => {
        const other = steps.find((one) => one.node.id === id);
        return other?.number ? `step ${other.number}` : `“${other?.node.text ?? id}”`;
      };
      const after = into.map(
        (arrow) => `${nameOfStep(arrow.from)}${arrow.label ? ` when the answer is “${arrow.label}”` : ''}`,
      );
      const then = out.map((arrow) => `${arrow.label ? `${arrow.label}: ` : ''}${nameOfStep(arrow.to)}`);
      const foot = [
        after.length > 0 ? `Comes after ${after.join(', or ')}.` : 'The flow starts here.',
        then.length > 0 ? `Then ${then.join('; ')}.` : 'The flow ends here.',
      ].join(' ');
      return {
        kicker: step.number !== null ? `Step ${step.number} · picked` : 'Picked, off the main path',
        title: node.text,
        where,
        marks,
        failing,
        sections: [],
        buttons,
        about: facts?.here ? { name: facts.def?.name ?? baseName(facts.path), path: facts.path } : null,
        foot,
      };
    }
    // A box of a picture.
    const graph = pick.graph === 'deps' ? map.deps : map.calls;
    const box = graph.nodes.find((one) => one.id === pick.id);
    if (!box) return null;
    const failing = failingOf([...box.failing, ...box.covering]);
    const defName = box.kind === 'function' ? box.id.slice(box.id.indexOf('#') + 1) : null;
    const numbers =
      box.path && (box.kind === 'file' || box.kind === 'function') ? ctx.numbers(box.path, defName ?? undefined) : [];
    const where =
      box.kind === 'package'
        ? 'A package from outside the project'
        : box.kind === 'other'
          ? 'The map cannot tell where it leads'
          : box.kind === 'file'
            ? folderOf(box.path ?? '') || './'
            : `${box.defKind ?? 'function'} in ${baseName(box.path ?? '')}`;
    const marks: Mark[] =
      box.kind === 'package' || box.kind === 'other'
        ? [{ kind: 'other', text: 'Another project or package' }]
        : [changeMark(box), ...failMarks(box.failing, box.covering), ...yoursMark(box.yours), ...pathMark(numbers)];
    const sections: Section[] = [];
    const buttons: Shown['buttons'] = [];
    const via = box.via;
    const centre = ctx.center();
    if (pick.graph === 'deps') {
      if (via && box.layer < 0 && centre) {
        sections.push({ title: `What it takes from ${baseName(centre.path)}, on line ${via.line}`, names: box.names });
      } else if (via && box.layer > 0) {
        sections.push({ title: `What ${baseName(via.path)} takes from it, on line ${via.line}`, names: box.names });
      }
      if (box.layer > 0) {
        const needs = graph.edges
          .filter((edge) => edge.from === box.id)
          .map((edge) => graph.nodes.find((one) => one.id === edge.to)?.label ?? '');
        if (needs.length > 0) sections.push({ title: 'What it needs in turn', names: needs });
      }
      if (via && box.layer !== 0) {
        buttons.push({ label: `Open the import, line ${via.line}`, run: () => ctx.open(via.path, via.line) });
      }
    } else if (via && box.layer !== 0) {
      const title =
        box.layer < 0
          ? `Where it calls it, line ${via.line}`
          : `Where ${baseName(via.path)} calls it, line ${via.line}`;
      sections.push({ title, code: box.code });
      buttons.push({ label: `Open the call, line ${via.line}`, run: () => ctx.open(via.path, via.line) });
    }
    if (box.kind === 'file' && box.path) {
      const path = box.path;
      buttons.push({ label: `Open ${baseName(path)}`, run: () => ctx.open(path) });
    }
    if (box.kind === 'function' && box.path && box.layer >= 0 && box.line) {
      const [path, line] = [box.path, box.line];
      buttons.push({ label: `Open ${defName}, line ${line}`, run: () => ctx.open(path, line) });
    }
    if (box.layer !== 0 && box.path && (box.kind === 'file' || box.kind === 'function')) {
      const path = box.path;
      buttons.push({ label: 'Center the map on it', run: () => ctx.centerOn(path, defName) });
    }
    buttons.push(...checksButton(failing));
    return {
      kicker: 'Picked',
      title: box.label,
      where: [where],
      marks,
      failing,
      sections,
      buttons,
      about: box.path ? { name: defName ?? box.label, path: box.path } : null,
      foot: null,
    };
  });

  return (
    <Show
      when={shown()}
      fallback={
        <section class="map-pick empty" aria-label="Picked">
          <p class="fine">Pick a box to see what it is and what to do with it.</p>
        </section>
      }
    >
      {(now) => (
        <section class="map-pick" aria-label="Picked">
          <h3 class="map-kicker">{now().kicker}</h3>
          <p class="map-pick-title">{now().title}</p>
          <For each={now().where}>{(line) => <p class="map-pick-where">{line}</p>}</For>
          <Show when={now().marks.length > 0}>
            <ul class="map-pick-marks">
              <For each={now().marks}>
                {(mark) => (
                  <li data-mark={mark.kind}>
                    <Show when={mark.kind === 'changed'}>
                      <span class="map-dot" aria-hidden="true" />
                    </Show>
                    <Show when={mark.kind === 'fail'}>
                      <span class="map-fail-sign" aria-hidden="true">
                        !
                      </span>
                    </Show>
                    <Show when={mark.kind === 'yours' || mark.kind === 'since'}>
                      <span class="map-ring" aria-hidden="true" />
                    </Show>
                    <Show when={mark.kind === 'other'}>
                      <span class="map-dash" aria-hidden="true" />
                    </Show>
                    <Show when={mark.number}>{(number) => <Badge number={number()} />}</Show>
                    <Show when={mark.kind === 'grey'}>
                      <span class="map-grey-sign" aria-hidden="true" />
                    </Show>
                    {mark.text}
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <For each={now().failing}>
            {(test) => (
              <div class="map-fail-card">
                <p class="map-fail-name">{test.test}</p>
                <p class="map-fail-where">
                  {baseName(test.path)}, line {test.line}
                </p>
                <p class="map-fail-message">{test.message}</p>
                <button type="button" class="btn tiny" onClick={() => ctx.open(test.path, test.line)}>
                  Open the failing test, line {test.line}
                </button>
              </div>
            )}
          </For>
          <For each={now().sections}>
            {(section) => (
              <div class="map-pick-section">
                <p class="map-pick-say">{section.title}</p>
                <Show when={section.text}>
                  <p class="map-pick-text">{section.text}</p>
                </Show>
                <Show when={section.names && section.names.length > 0}>
                  <p class="map-pick-names">{section.names!.join(', ')}</p>
                </Show>
                <Show when={section.code && section.code.length > 0}>
                  <pre class="map-code">
                    <For each={section.code}>
                      {(line) => (
                        <span
                          class="map-code-line"
                          classList={{ here: line.line === Number(/line (\d+)/.exec(section.title)?.[1]) }}
                        >
                          <span class="map-code-no">{line.line}</span>
                          {line.text || ' '}
                        </span>
                      )}
                    </For>
                  </pre>
                </Show>
              </div>
            )}
          </For>
          <div class="map-pick-buttons">
            <For each={now().buttons}>
              {(button) => (
                <button type="button" class="btn small map-wide" onClick={() => button.run()}>
                  {button.label}
                </button>
              )}
            </For>
            <Show when={now().about}>
              {(about) => (
                <Show
                  when={now().failing.length > 0}
                  fallback={<AskSplit ctx={ctx} what="explain it" text={() => explainText(about())} wide />}
                >
                  <AskSplit ctx={ctx} what="fix" text={() => fixText(about(), now().failing)} writes wide />
                </Show>
              )}
            </Show>
          </div>
          <Show when={now().foot}>
            <p class="fine map-pick-foot">{now().foot}</p>
          </Show>
        </section>
      )}
    </Show>
  );
}
