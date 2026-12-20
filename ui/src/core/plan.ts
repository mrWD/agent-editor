/**
 * The plan of a task: a flow chart of what the task is meant to become.
 *
 * The core keeps the plan and makes every change to it; this file holds what
 * the interface knows of it, the commands, and how the chart is laid out. The
 * layout is the one of the Map view's flow chart (`layoutFlow`), used once for
 * each piece of the plan that hangs together.
 */

import { createStore, reconcile } from 'solid-js/store';
import { core } from './client';
import { layoutFlow, type FlowArrow, type FlowNode } from './flow';

/** The kinds of the flow, and the elements Engineering mode adds beside it. */
export type FlowKind = 'step' | 'ask' | 'note';
export type StructureKind = 'class' | 'interface' | 'abstract' | 'component' | 'loop' | 'outside';
export type BlockKind = FlowKind | StructureKind;

/** A step or a question: what is built, joined by the arrows of the flow. */
export const inFlow = (kind: BlockKind): boolean => kind === 'step' || kind === 'ask';
/** What Simple mode draws: the flow and its notes. */
export const inSimple = (kind: BlockKind): boolean => kind === 'step' || kind === 'ask' || kind === 'note';
/** What may hold other elements in Engineering mode. */
export const holds = (kind: BlockKind): boolean => kind === 'component' || kind === 'loop';
/** What lists fields and methods under its name. */
export const hasMembers = (kind: BlockKind): boolean =>
  kind === 'class' || kind === 'interface' || kind === 'abstract' || kind === 'outside' || kind === 'component';

/**
 * Where a block stands: in the plan and not built, being built, built,
 * proposed by an agent and waiting for a yes, taken by the user for
 * themselves, in the code before the task started, or done by the user.
 */
export type BlockState = 'planned' | 'building' | 'built' | 'proposed' | 'yours' | 'before' | 'done';

/** What a link of Engineering mode says one element is to another. */
export type LinkKind =
  'inheritance' | 'realisation' | 'composition' | 'aggregation' | 'dependency' | 'call' | 'data' | 'async';
export type PlanLink = { from: string; to: string; kind: LinkKind; label: string | null };

/** Where in the code the user said a block is. `place` null: not in the code yet. */
export type CodeLink = { place: Place | null; why: string; name?: string };

/** A place proposed for a block, with the rule that found it (see `whyWords`). */
export type Found = {
  place: Place;
  why: string;
  name: string | null;
  kind: string | null;
  /** The task changed lines of it. */
  changed: boolean;
  /** Its first lines as they are now, each with its number. */
  excerpt: [number, string][];
};

/** A file of the task, and a line in it when that is known; `to` is the last line when it is a stretch of lines. */
export type Place = { path: string; line: number | null; to?: number | null };

export type Block = {
  id: string;
  kind: BlockKind;
  /** The name on the block. */
  text: string;
  /** "What this block should do", when the name does not say enough. */
  details: string;
  state: BlockState;
  /** The agent that built or proposed it, and its name at that time. */
  by: string | null;
  byName: string | null;
  /** When it was built or proposed. */
  at: number | null;
  /** For a built block: the files that turn changed. For one drawn from the code: where it is. */
  files: Place[];
  /** Where a block an agent wrote came from. `null` for the user's own. */
  from: 'draft' | 'build' | 'code' | null;
  /** The tests the agent named as proof that the built block works. */
  proved?: string[];
  /** For a built block: how many lines its turn put in and took out, and the definition they are in. */
  added?: number;
  removed?: number;
  how?: string;
  /** The agent the block is given to: it builds it. Unset: whichever agent the task has then. */
  agent?: string;
  /** Where in the code the user said it is. */
  code?: CodeLink;
  /** Engineering mode: fields and methods, the component or loop it stands in, where the user put it. */
  members?: string[];
  inside?: string;
  pos?: { x: number; y: number };
};

export type PlanArrow = { from: string; to: string; label: string | null };

export type PlanCounts = {
  built: number;
  total: number;
  building: number;
  planned: number;
  proposed: number;
  /** Done by the user, who said so. */
  done?: number;
};

export type Plan = {
  /** Grows with every change, so an older plan is never taken for the newest. */
  rev: number;
  blocks: Block[];
  arrows: PlanArrow[];
  /** The links of Engineering mode. */
  links?: PlanLink[];
  /** "Agents build only what is in the plan." */
  only: boolean;
  /** Why the agent's last draft could not be used. */
  problem: string | null;
  /** What the agent is doing for the plan right now. */
  busy: { kind: 'build'; blockId: string } | { kind: 'draft' } | { kind: 'draw' } | null;
  /** The block "Build the next block" would build, or why there is none. */
  next: string | null;
  nextWhy: string | null;
  counts: PlanCounts;
};

const [all, setAll] = createStore<Record<string, Plan>>({});

/** What is known of a task's plan. `undefined` until it has been asked for. */
export function planOf(taskId: string): Plan | undefined {
  return all[taskId];
}

function take(taskId: string, plan: Plan) {
  // An answer may arrive after the news of a later change. The later plan stays.
  if ((all[taskId]?.rev ?? -1) > plan.rev) return;
  setAll(taskId, reconcile(plan, { key: 'id' }));
}

export async function loadPlan(taskId: string): Promise<void> {
  take(taskId, await core.request<Plan>('plan.get', { taskId }));
}

/** Keeps a task's plan current while its screen is shown. Returns what stops it. */
export function watchPlan(taskId: string): () => void {
  const load = () => void loadPlan(taskId).catch(() => {});
  load();
  // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
  return core.onEvent((event) => {
    if (event.event === 'plan.changed' && event.data.taskId === taskId) take(taskId, event.data.plan as Plan);
    // After the connection was lost, changes may have been missed.
    if (event.event === 'link.open' || event.event === 'resync') load();
  });
}

/**
 * Sends one command of the plan. Every command answers with the plan as it
 * stands after; the same plan goes to every window as news.
 */
async function command(method: string, taskId: string, more: Record<string, unknown> = {}): Promise<string | null> {
  const { blockId, ...plan } = await core.request<Plan & { blockId?: string }>(`plan.${method}`, { taskId, ...more });
  take(taskId, plan);
  return blockId ?? null;
}

/** Adds a block: after the block `after`, joined to it by an arrow, or loose. Returns its id. */
export const addBlock = (taskId: string, kind: BlockKind, after?: string | null) =>
  command('add', taskId, { kind, after: after ?? undefined });
export const editBlock = (taskId: string, blockId: string, change: { text?: string; details?: string }) =>
  command('edit', taskId, { blockId, ...change });
/** Draws an arrow, or changes the label of the one that is there. */
export const connectBlocks = (taskId: string, from: string, to: string, label: string) =>
  command('connect', taskId, { from, to, label });
export const disconnectBlocks = (taskId: string, from: string, to: string) =>
  command('disconnect', taskId, { from, to });
export const removeBlock = (taskId: string, blockId: string) => command('remove', taskId, { blockId });
/** "I will do it myself", or giving the block back. */
export const takeBlock = (taskId: string, blockId: string, mine: boolean) => command('take', taskId, { blockId, mine });
/** Says yes to one proposed block, or to all of them when none is named. */
export const acceptBlock = (taskId: string, blockId?: string) => command('accept', taskId, { blockId });
export const declineBlock = (taskId: string, blockId?: string) => command('decline', taskId, { blockId });
export const setOnlyPlan = (taskId: string, on: boolean) => command('only', taskId, { on });
export const dismissPlanProblem = (taskId: string) => command('dismiss', taskId);
/** Builds one block, or the next one the plan allows when none is named. It sends the agent a message. */
export const buildBlock = (taskId: string, blockId?: string) => command('build', taskId, { blockId });
/** Asks the agent to draw a plan: of the task as its first message describes it, or of the code as it is. */
export const draftPlan = (taskId: string, from: 'issue' | 'code') => command('draft', taskId, { from });
/** "Done by me", or `done` false to say the blocks are not done after all. */
export const markDone = (taskId: string, blockIds: string[], done: boolean) =>
  command('done', taskId, { blockIds, done });
/** Gives blocks to an agent, which then builds them; every block it can be when none are named. */
export const giveBlocks = (taskId: string, blockIds: string[] | null, agentId: string) =>
  command('give', taskId, { blockIds: blockIds ?? undefined, agentId });
/** Draws a link of Engineering mode, or takes it away. */
export const linkBlocks = (taskId: string, from: string, to: string, kind: LinkKind, label = '') =>
  command('link', taskId, { from, to, kind, label });
export const unlinkBlocks = (taskId: string, from: string, to: string, kind: LinkKind) =>
  command('unlink', taskId, { from, to, kind });
/** Puts an element inside a component or a loop, or takes it out with `null`. */
export const putInside = (taskId: string, blockId: string, container: string | null) =>
  command('inside', taskId, { blockId, container: container ?? undefined });
/** Where the user put an element in Engineering mode. */
export const placeBlock = (taskId: string, blockId: string, x: number, y: number) =>
  command('place', taskId, { blockId, x, y });
export const setMembers = (taskId: string, blockId: string, members: string) =>
  command('members', taskId, { blockId, members });
/**
 * Says where in the code a block is (`place`, with the rule that found it), that it is not in the
 * code yet (`place` null), or forgets what was said (`clear`).
 */
export const setCode = (
  taskId: string,
  blockId: string,
  said: { place: Place | null; why?: string; name?: string | null } | 'clear',
) =>
  command(
    'code',
    taskId,
    said === 'clear' ? { blockId, clear: true } : { blockId, ...said, name: said.name ?? undefined },
  );

/** The blocks along the arrows from one block to another, both included, in the order of the plan. */
export async function sequenceOf(taskId: string, from: string, to: string): Promise<string[]> {
  return (await core.request<{ ids: string[] }>('plan.sequence', { taskId, from, to })).ids;
}

/** What is known of where blocks are in the code, kept while the Plan view is open. */
export type Matched = { found: Record<string, Found[]>; files: string[] };

/** Proposes where in the code each block is, by the rules `whyWords` says. Changes nothing. */
export async function matchBlocks(taskId: string, blockIds: string[]): Promise<Matched> {
  const answer = await core.request<{ blocks: { blockId: string; found: Found[] }[]; files: string[] }>('plan.match', {
    taskId,
    blockIds,
  });
  return {
    found: Object.fromEntries(answer.blocks.map((one) => [one.blockId, one.found])),
    files: answer.files,
  };
}

/** The text of a race on the plan, and the project it starts in. */
export async function raceText(
  taskId: string,
  blockIds: string[] | null,
): Promise<{ projectId: string; text: string }> {
  return core.request('plan.raceText', { taskId, blockIds: blockIds ?? undefined });
}

// ----- words -----

export const kindWord: Record<BlockKind, string> = {
  step: 'Step',
  ask: 'Question',
  note: 'Note',
  class: 'Class',
  interface: 'Interface',
  abstract: 'Abstract class',
  component: 'Component',
  loop: 'Loop',
  outside: 'Outside system',
};

/** What each link means, in the words of the palette. */
export const linkWords: Record<LinkKind, { name: string; verb: string }> = {
  inheritance: { name: 'Inheritance', verb: 'extends' },
  realisation: { name: 'Realisation', verb: 'implements' },
  composition: { name: 'Composition', verb: 'owns' },
  aggregation: { name: 'Aggregation', verb: 'has' },
  dependency: { name: 'Dependency', verb: 'uses' },
  call: { name: 'Call', verb: 'calls' },
  data: { name: 'Data flow', verb: 'passes' },
  async: { name: 'Async message', verb: 'sends' },
};
export const LINK_KINDS = Object.keys(linkWords) as LinkKind[];

/** How sure a proposed place is, as the rule that found it says it. */
export function whyWords(why: string, by?: string | null): string {
  switch (why) {
    case 'built':
      return `Built here by ${by ?? 'the agent'}`;
    case 'drawn':
      return 'Named when the code was drawn';
    case 'same':
      return 'The name is the same';
    case 'name':
      return 'The name matches';
    case 'words':
      return 'Only the words match';
    case 'picked':
      return 'You picked this place';
    default:
      return 'Not in the code yet';
  }
}

/** Why a rule found a place, in a sentence the user can check. */
export function whyExplained(why: string, by?: string | null): string {
  switch (why) {
    case 'built':
      return `${by ?? 'The agent'} built the block in these lines.`;
    case 'drawn':
      return 'The agent named this place when it drew the code.';
    case 'same':
      return 'This definition is called what the block says.';
    case 'name':
      return 'The name of this definition is made of the block’s words.';
    case 'words':
      return 'The block’s words are in this code, but not in its name.';
    case 'picked':
      return 'You picked these lines.';
    default:
      return 'You said it is not in the code yet.';
  }
}

/**
 * Where a block stands in the code, for the marks at its corner: in the code (the user said where, or an
 * agent built it or drew it there), a place is proposed, or not in the code yet. `null`: nothing is known.
 */
export function codeStatus(block: Block, found: Found[] | undefined): 'in' | 'proposed' | 'none' | null {
  if (block.code) return block.code.place ? 'in' : 'none';
  if ((block.state === 'built' || block.state === 'before') && block.files.some((place) => place.line)) return 'in';
  if (found === undefined) return null;
  return found.length > 0 ? 'proposed' : 'none';
}

/** "line 3" or "lines 4 to 9": where in its file a place is, or nothing when no line is known. */
export function linesOf(place: Place): string {
  if (!place.line) return '';
  return place.to && place.to > place.line ? `lines ${place.line} to ${place.to}` : `line ${place.line}`;
}

/** The files of a block, each once, with all its stretches of lines in words. */
export function filesOf(block: Pick<Block, 'files'>): { place: Place; words: string }[] {
  const byPath = new Map<string, Place[]>();
  for (const place of block.files) byPath.set(place.path, [...(byPath.get(place.path) ?? []), place]);
  return [...byPath.values()].map((places) => {
    const said = places.map(linesOf).filter(Boolean);
    // "lines 4 to 9 and 20 to 22": the word is said once.
    const words = said
      .map((one, index) => (index === 0 ? one : one.replace(/^lines? /, '')))
      .join(said.length > 2 ? ', ' : ' and ');
    return { place: places[0]!, words };
  });
}

/** Whether a file is a test by its name: in a tests folder, or called `*.test.*`, `*.spec.*`, `*_test.*`, `test_*`. */
export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|(^|\/)test_[^/]+$/i.test(path);
}

/** What shows that a built block works: the tests the agent named, and the test files its turn changed. */
export function proofOf(block: Pick<Block, 'files' | 'proved'>): { tests: string[]; files: Place[] } {
  const files = filesOf(block)
    .map((one) => one.place)
    .filter((place) => isTestFile(place.path));
  return { tests: block.proved ?? [], files };
}

export function stateWord(state: BlockState): string {
  switch (state) {
    case 'planned':
      return 'Planned';
    case 'building':
      return 'Being built';
    case 'built':
      return 'Built';
    case 'proposed':
      return 'Proposed';
    case 'yours':
      return 'Planned, yours';
    case 'before':
      return 'Was in the code before';
    case 'done':
      return 'Done by you';
  }
}

/** The head of the Plan view: "3 of 7 built", or "4 of 7 done, 1 of them by you". */
export function doneLine(counts: PlanCounts): string {
  if (counts.total === 0) return 'Nothing to build yet';
  const mine = counts.done ?? 0;
  if (mine === 0) return `${counts.built} of ${counts.total} built`;
  return `${counts.built + mine} of ${counts.total} done, ${mine} of them by you`;
}

/** "2 of 5 built · 1 being built · 1 planned · 1 proposed", with what there is none of left out. */
export function countsLine(counts: PlanCounts): string {
  if (counts.total === 0) return 'Nothing to build yet';
  const parts = [`${counts.built} of ${counts.total} built`];
  if ((counts.done ?? 0) > 0) parts.push(`${counts.done} done by you`);
  if (counts.building > 0) parts.push(`${counts.building} being built`);
  if (counts.planned > 0) parts.push(`${counts.planned} planned`);
  if (counts.proposed > 0) parts.push(`${counts.proposed} proposed`);
  return parts.join(' · ');
}

/** What a block is called for someone who cannot see the chart: what it is, how it stands, where it leads. */
export function describeBlock(block: Block, plan: Pick<Plan, 'blocks' | 'arrows'>): string {
  const next = plan.arrows
    .filter((arrow) => arrow.from === block.id)
    .map((arrow) => {
      const text = plan.blocks.find((other) => other.id === arrow.to)?.text ?? '';
      return arrow.label ? `${arrow.label}: ${text}` : text;
    });
  // A note is neither built nor planned, and neither is an element of Engineering mode.
  const stands = inFlow(block.kind) ? ` ${stateWord(block.state)}.` : '';
  const stop = /[.?!…]$/.test(block.text) ? '' : '.';
  return `${kindWord[block.kind]}: ${block.text}${stop}${stands}${next.length > 0 ? ` Then ${next.join('; ')}.` : ''}`;
}

// ----- laying the chart out -----

/** A block of the chart with its place. */
export type PlanBox = { id: string; x: number; y: number; w: number; h: number };
/** An arrow of the chart: the path to draw and where its label goes. */
export type PlanLine = PlanArrow & { d: string; lx: number; ly: number; anchor: 'start' | 'middle' };
/** Where the small "add a block after this one" button of a block stands. */
export type PlanPlus = { after: string; x: number; y: number };
export type PlanLayout = { width: number; height: number; boxes: PlanBox[]; lines: PlanLine[]; plus: PlanPlus[] };

/** The button under the last block of a line: 24 across, 8 under the block. */
const PLUS = 24;
const PLUS_GAP = 8;

/**
 * Moves a path of the flow layout to the right and down. Those paths are made
 * of three commands only: `M x y`, `V y` and `H x`.
 */
export function movedBy(d: string, right: number, down: number): string {
  const parts = d.split(' ');
  const out: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part === 'M') {
      out.push(part, String(Number(parts[index + 1]) + right), String(Number(parts[index + 2]) + down));
      index += 2;
    } else if (part === 'V' || part === 'H') {
      out.push(part, String(Number(parts[index + 1]) + (part === 'V' ? down : right)));
      index += 1;
    } else {
      out.push(part);
    }
  }
  return out.join(' ');
}

/** The blocks that hang together through arrows, group by group, in the order of the plan. */
function groupsOf(blocks: Block[], arrows: PlanArrow[]): Block[][] {
  const group = new Map<string, number>();
  const groups: Block[][] = [];
  for (const block of blocks) {
    if (group.has(block.id)) continue;
    const mine = groups.length;
    const open = [block.id];
    group.set(block.id, mine);
    while (open.length > 0) {
      const at = open.pop()!;
      for (const arrow of arrows) {
        const other = arrow.from === at ? arrow.to : arrow.to === at ? arrow.from : null;
        if (other !== null && !group.has(other) && blocks.some((known) => known.id === other)) {
          group.set(other, mine);
          open.push(other);
        }
      }
    }
    groups.push(blocks.filter((known) => group.get(known.id) === mine));
  }
  return groups;
}

/**
 * The number of each step and question, as the chart shows it: in the order of the plan, which is the
 * order they are built in. What only waits for a yes has none yet.
 */
export function numbersOf(blocks: Block[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const block of blocks) {
    if (inFlow(block.kind) && block.state !== 'proposed') numbers.set(block.id, numbers.size + 1);
  }
  return numbers;
}

/** The room a block's number and its mark take beside its name, in letters. */
const MARK_ROOM = 4;

/**
 * Lays a plan out. Each group of blocks that hang together is laid out as the
 * Map view lays out a flow, starting from the block nothing leads to, and the
 * groups stand under each other: loose blocks and notes come out as rows of their own.
 */
export function layoutPlan(plan: Pick<Plan, 'blocks' | 'arrows'>): PlanLayout {
  // Simple mode draws the flow and its notes; what Engineering mode adds stands elsewhere.
  const shown = plan.blocks.filter((block) => inSimple(block.kind));
  const known = new Set(shown.map((block) => block.id));
  const arrows = plan.arrows.filter((arrow) => known.has(arrow.from) && known.has(arrow.to));
  const layout: PlanLayout = { width: 0, height: 0, boxes: [], lines: [], plus: [] };
  /** Where the middle of the first group's first block is. */
  let line: number | null = null;

  for (const group of groupsOf(shown, arrows)) {
    const inGroup = new Set(group.map((block) => block.id));
    const own = arrows.filter((arrow) => inGroup.has(arrow.from));
    // The flow starts at its first node: the block nothing leads to, when there is one.
    const start = group.find((block) => !own.some((arrow) => arrow.to === block.id)) ?? group[0];
    const nodes: FlowNode[] = [start, ...group.filter((block) => block !== start)].map((block) => ({
      id: block.id,
      kind: block.kind === 'ask' ? 'ask' : 'step',
      // A step and a question show their number and their mark beside the name: room is made for them.
      text: block.kind === 'note' ? block.text : `${' '.repeat(MARK_ROOM)}${block.text}`,
      changed: false,
      path: null,
      line: null,
    }));
    const flowArrows: FlowArrow[] = own.map((arrow) => ({ from: arrow.from, to: arrow.to, label: arrow.label }));
    const flow = layoutFlow({ nodes, arrows: flowArrows });

    // Groups stand under each other on one line: the start of each is centred under the start of the first.
    const first = flow.boxes.find((box) => box.id === start.id)!;
    const middle = first.x + first.w / 2;
    line ??= middle;
    const right = Math.max(0, line - middle);
    const top = layout.height;
    for (const box of flow.boxes) {
      layout.boxes.push({ id: box.id, x: box.x + right, y: box.y + top, w: box.w, h: box.h });
    }
    // The layout answers with one line per arrow, in the order of the arrows.
    flow.lines.forEach((drawn, index) => {
      layout.lines.push({
        ...own[index],
        d: movedBy(drawn.d, right, top),
        lx: drawn.lx + right,
        ly: drawn.ly + top,
        anchor: drawn.anchor,
      });
    });
    let bottom = flow.height;
    for (const block of group) {
      // What can be built on gets a button under it, when it is the end of its line.
      const leads = own.some((arrow) => arrow.from === block.id);
      if (leads || block.kind === 'note' || block.state === 'proposed') continue;
      const box = flow.boxes.find((entry) => entry.id === block.id)!;
      const y = box.y + box.h + PLUS_GAP;
      layout.plus.push({ after: block.id, x: box.x + right + box.w / 2 - PLUS / 2, y: y + top });
      bottom = Math.max(bottom, y + PLUS + PLUS_GAP);
    }
    layout.width = Math.max(layout.width, flow.width + right);
    layout.height = top + bottom;
  }
  return layout;
}

// ----- Engineering mode -----

/** A box of Engineering mode. A container is drawn behind what it holds. */
export type EngBox = { id: string; x: number; y: number; w: number; h: number; container: boolean };
/** A line of Engineering mode, edge to edge: an arrow of the flow or a link, with where its label goes. */
export type EngLine = {
  from: string;
  to: string;
  kind: LinkKind | 'flow';
  label: string | null;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};
export type EngLayout = { width: number; height: number; boxes: EngBox[]; lines: EngLine[] };

/** Room around the chart, the gap under the flow, and the room a container keeps around what it holds. */
const EDGE = 24;
const UNDER = 48;
const GAP = 32;
/** The elements under the flow go on a new row past this width, so the chart stays as narrow as the flow. */
const ROW = 640;
const HOLD = 10;
const HOLD_HEAD = 24;

/** How large an element of Engineering mode is drawn: by its name and its members. */
export function elementSize(block: Pick<Block, 'kind' | 'text' | 'members'>): { w: number; h: number } {
  if (holds(block.kind)) return { w: 260, h: 140 };
  const members = block.members ?? [];
  const longest = Math.max(block.text.length, ...members.map((member) => member.length + 2));
  const w = Math.min(300, Math.max(block.kind === 'outside' ? 220 : 180, longest * 7.4 + 32));
  const head = block.kind === 'class' ? 36 : 50;
  return { w: Math.round(w), h: head + (members.length > 0 ? 10 + members.length * 17 : 0) };
}

/** Where a line from the middle of one box towards a point leaves the box. */
function edgeOf(box: { x: number; y: number; w: number; h: number }, toward: { x: number; y: number }) {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const t = Math.min(dx === 0 ? Infinity : box.w / 2 / Math.abs(dx), dy === 0 ? Infinity : box.h / 2 / Math.abs(dy));
  return { x: cx + dx * t, y: cy + dy * t };
}

/**
 * Lays the chart out for Engineering mode. The flow stands where Simple mode puts it, unless the user
 * moved a block; the elements stand where the user put them, or in a column beside the flow. A
 * component or a loop that holds elements is drawn around them, so it is moved by moving what it holds.
 */
export function layoutEngineering(plan: Pick<Plan, 'blocks' | 'arrows' | 'links'>): EngLayout {
  const simple = layoutPlan(plan);
  const boxes = new Map<string, EngBox>();
  for (const box of simple.boxes) {
    const block = plan.blocks.find((one) => one.id === box.id)!;
    const at = block.pos ?? { x: box.x + EDGE, y: box.y + EDGE + HOLD_HEAD };
    boxes.set(box.id, { id: box.id, x: at.x, y: at.y, w: box.w, h: box.h, container: false });
  }
  // Under the flow, in rows as wide as the flow: what the user has not put anywhere yet. The chart then
  // stays as narrow as the flow, so it is not shrunk.
  const right = Math.max(ROW, simple.width + EDGE);
  let row = { x: EDGE, y: (simple.height > 0 ? simple.height + EDGE + HOLD_HEAD : EDGE) + UNDER, tallest: 0 };
  const free = (size: { w: number; h: number }) => {
    if (row.x > EDGE && row.x + size.w > right) row = { x: EDGE, y: row.y + row.tallest + GAP, tallest: 0 };
    const at = { x: row.x, y: row.y };
    row = { x: row.x + size.w + GAP, y: row.y, tallest: Math.max(row.tallest, size.h) };
    return at;
  };
  const elements = plan.blocks.filter((block) => !inSimple(block.kind));
  for (const block of elements.filter((one) => !holds(one.kind))) {
    const size = elementSize(block);
    const at = block.pos ?? free(size);
    boxes.set(block.id, { id: block.id, ...at, ...size, container: false });
  }
  // A container is drawn around what it holds: the deepest first, so an outer one holds the inner ones too.
  const depth = (block: Block): number => {
    let count = 0;
    let at = block.inside;
    while (at && count < 50) {
      count++;
      at = plan.blocks.find((one) => one.id === at)?.inside;
    }
    return count;
  };
  const containers = elements.filter((one) => holds(one.kind)).sort((a, b) => depth(b) - depth(a));
  for (const block of containers) {
    const held = plan.blocks.filter((one) => one.inside === block.id).map((one) => boxes.get(one.id));
    const known = held.filter((box): box is EngBox => box !== undefined);
    if (known.length > 0) {
      const left = Math.min(...known.map((box) => box.x)) - HOLD;
      const top = Math.min(...known.map((box) => box.y)) - HOLD - HOLD_HEAD;
      // Wide enough for its own name over what it holds.
      const right = Math.max(left + 90 + block.text.length * 7, ...known.map((box) => box.x + box.w + HOLD));
      const bottom = Math.max(...known.map((box) => box.y + box.h)) + HOLD;
      boxes.set(block.id, { id: block.id, x: left, y: top, w: right - left, h: bottom - top, container: true });
    } else {
      const size = elementSize(block);
      const at = block.pos ?? free(size);
      boxes.set(block.id, { id: block.id, ...at, ...size, container: true });
    }
  }
  const lines: EngLine[] = [];
  const join = (from: string, to: string, kind: EngLine['kind'], label: string | null) => {
    const a = boxes.get(from);
    const b = boxes.get(to);
    if (!a || !b) return;
    const start = edgeOf(a, { x: b.x + b.w / 2, y: b.y + b.h / 2 });
    const end = edgeOf(b, { x: a.x + a.w / 2, y: a.y + a.h / 2 });
    lines.push({ from, to, kind, label, x1: start.x, y1: start.y, x2: end.x, y2: end.y });
  };
  for (const arrow of plan.arrows) join(arrow.from, arrow.to, 'flow', arrow.label);
  for (const link of plan.links ?? []) join(link.from, link.to, link.kind, link.label);
  const all = [...boxes.values()];
  // Containers first, so what they hold is drawn over them.
  const ordered = [...all.filter((box) => box.container), ...all.filter((box) => !box.container)];
  return {
    width: Math.max(EDGE * 2, ...all.map((box) => box.x + box.w + EDGE)),
    height: Math.max(EDGE * 2, ...all.map((box) => box.y + box.h + EDGE)),
    boxes: ordered,
    lines,
  };
}
