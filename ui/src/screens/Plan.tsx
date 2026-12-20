import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from 'solid-js';
import { createStore } from 'solid-js/store';
import { go, route, taskHref } from '../app/router';
import { ago, Chip, Icon } from '../components/bits';
import {
  BlockTip,
  endsOf,
  LinkMarkers,
  MatchCard,
  nameOf,
  Palette,
  RacePicker,
  shortOf,
  StatusMark,
} from '../components/PlanParts';
import { arrange, openMenu, openMenuAt, type MenuItem } from '../core/menu';
import {
  acceptBlock,
  addBlock,
  buildBlock,
  codeStatus,
  connectBlocks,
  countsLine,
  declineBlock,
  describeBlock,
  disconnectBlocks,
  dismissPlanProblem,
  doneLine,
  draftPlan,
  editBlock,
  filesOf,
  giveBlocks,
  hasMembers,
  holds,
  inFlow,
  inSimple,
  kindWord,
  LINK_KINDS,
  layoutEngineering,
  layoutPlan,
  linkBlocks,
  linkWords,
  markDone,
  matchBlocks,
  numbersOf,
  placeBlock,
  planOf,
  proofOf,
  putInside,
  removeBlock,
  sequenceOf,
  setCode,
  setMembers,
  setOnlyPlan,
  stateWord,
  takeBlock,
  unlinkBlocks,
  type Block,
  type BlockKind,
  type BlockState,
  type LinkKind,
  type Matched,
  type Place,
} from '../core/plan';
import { agentOf, state as app, type Task } from '../core/store';
import { openInEditor, saveAll } from '../core/work';
import { Lines, Stage } from './Map';
import { blockItems, planGroundItems } from '../menus/plan';
import { showMenu } from '../menus/show';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** "5, 7 and 9" */
const listed = (words: string[]) =>
  words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;

/** The block the user picked in each task, so a look at the code and back does not lose it. */
const [chosen, setChosen] = createStore<Record<string, string | undefined>>({});
/** The blocks picked together in each task, two or more, and how they were picked. */
const [many, setMany] = createStore<Record<string, string[] | undefined>>({});
const [pickedHow, setPickedHow] = createStore<Record<string, 'hand' | 'lasso' | 'sequence' | undefined>>({});
/** The block a task's next message is not about after all: the user left it out. */
const [leftOut, setLeftOut] = createStore<Record<string, string | undefined>>({});
/** What is known of where each block of a task is in the code, since the view was last matched. */
const [matched, setMatched] = createStore<Record<string, Matched | undefined>>({});

/** Whether the chart shows the marks of how each block stands. Kept in this browser, as the theme is. */
const INDICATORS_KEY = 'ae.plan.indicators';
/** Simple or Engineering, kept the same way. */
const MODE_KEY = 'ae.plan.mode';

function kept(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    // Storage may be refused; the choice then holds for this window only.
    return null;
  }
}
function keep(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // As above.
  }
}

const [indicators, setIndicatorsShown] = createSignal(kept(INDICATORS_KEY) !== '0');
const [mode, setModeShown] = createSignal<'simple' | 'engineering'>(
  kept(MODE_KEY) === 'engineering' ? 'engineering' : 'simple',
);
function showIndicators(on: boolean) {
  setIndicatorsShown(on);
  keep(INDICATORS_KEY, on ? null : '0');
}
function setMode(next: 'simple' | 'engineering') {
  setModeShown(next);
  keep(MODE_KEY, next === 'simple' ? null : next);
}

/** Shows a block in the Plan view: for the lines of the conversation that name one. */
export function showBlock(taskId: string, blockId: string) {
  batch(() => {
    setChosen(taskId, blockId);
    setMany(taskId, undefined);
  });
  go(taskHref(taskId, 'plan'));
}

/** The block the next message is about: the one picked in the Plan view, while that view is on screen. */
function aboutBlock(taskId: string): Block | null {
  const now = route();
  if (now.page !== 'task' || now.id !== taskId || now.view !== 'plan') return null;
  const id = chosen[taskId];
  if (!id || leftOut[taskId] === id) return null;
  return planOf(taskId)?.blocks.find((block) => block.id === id && block.kind !== 'note') ?? null;
}

/** What goes in front of a message about a block of the plan, so the agent knows which one is meant. */
export function planAboutText(taskId: string): string | null {
  const block = aboutBlock(taskId);
  return block ? `About the block \`${block.id}\` of the plan, “${block.text}”:` : null;
}

/** Above the message box: what the message is about, with a way to leave it out. */
export function PlanAbout(props: { taskId: string }): JSX.Element {
  return (
    <Show when={aboutBlock(props.taskId)}>
      {(block) => (
        <div class="quote-chip plan-about">
          <span class="fine">About</span>
          <span class="plan-about-chip">plan</span>
          <span class="plan-about-chip">block: {block().text}</span>
          <button type="button" class="link" onClick={() => setLeftOut(props.taskId, block().id)}>
            Leave it out
          </button>
        </div>
      )}
    </Show>
  );
}

/** The small pictures of the toolbar's three kinds of block. */
const kindIcon: Partial<Record<BlockKind, () => JSX.Element>> = {
  step: () => (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="12" height="8" rx="2" />
    </svg>
  ),
  ask: () => (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2l6 6-6 6-6-6 6-6z" />
    </svg>
  ),
  note: () => (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d="M3 4h10M3 8h10M3 12h6" />
    </svg>
  ),
};

const kinds: { kind: BlockKind; word: string; what: string }[] = [
  { kind: 'step', word: 'Step', what: 'a step' },
  { kind: 'ask', word: 'Question', what: 'a question' },
  { kind: 'note', word: 'Note', what: 'a note' },
];

/** What the states look like, in the order the design lists them. */
const legend: { state: BlockState; word: string }[] = [
  { state: 'built', word: 'Built' },
  { state: 'building', word: 'Being built' },
  { state: 'planned', word: 'Planned' },
  { state: 'yours', word: 'Yours' },
  { state: 'done', word: 'Done by you' },
  { state: 'proposed', word: 'Proposed by an agent' },
  { state: 'before', word: 'Was in the code before' },
];

/** The marks at the corner of a block while it is matched with the code. */
const codeLegend: { status: 'in' | 'proposed' | 'none'; word: string }[] = [
  { status: 'in', word: 'In the code' },
  { status: 'proposed', word: 'A place is proposed' },
  { status: 'none', word: 'Not in the code yet' },
];

function CodeMark(props: { status: 'in' | 'proposed' | 'none' }): JSX.Element {
  return (
    <span class={`plan-code-mark ${props.status}`} aria-hidden="true">
      <svg width="12" height="10" viewBox="0 0 12 10">
        <path
          d="M4 2L1 5l3 3M8 2l3 3-3 3"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </span>
  );
}

/** What a stand-in or a picked element of Engineering mode shows above its name. */
const stereotype: Partial<Record<BlockKind, string>> = {
  interface: '«interface»',
  abstract: '«abstract»',
  outside: '«outside»',
};

/**
 * The Plan view: what the task is meant to become, as a flow chart. The user
 * draws it or lets the agent draft it; the agent builds it block by block,
 * when the user says so. Blocks are picked one by one, with Shift-click, a
 * lasso or along the arrows, and handed to an agent, to a race, marked as done
 * by the user, or matched with the code. Engineering mode draws the structure
 * beside the flow.
 */
export function PlanView(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  const agentName = () => agentOf(props.task)?.name ?? 'the agent';
  const taskAgent = () => props.task.info.agentId;
  const canSend = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';

  const plan = () => planOf(taskId);
  const blocks = () => plan()?.blocks ?? [];
  const arrows = () => plan()?.arrows ?? [];
  const links = () => plan()?.links ?? [];
  const engineering = () => mode() === 'engineering';
  /** What the chart draws: in Simple mode the flow and its notes, in Engineering mode everything. */
  const shown = () => (engineering() ? blocks() : blocks().filter((block) => inSimple(block.kind)));
  const byId = createMemo(() => new Map(blocks().map((block) => [block.id, block])));
  const numbers = createMemo(() => numbersOf(blocks()));
  const textOf = (id: string) => byId().get(id)?.text ?? '';
  const stateOf = (id: string) => byId().get(id)?.state;
  const waiting = () => blocks().filter((block) => block.state === 'proposed').length;
  const elements = () => blocks().filter((block) => !inSimple(block.kind));

  // ----- what is picked -----

  /** Every block picked: one, or several together. */
  const selection = (): string[] => many[taskId] ?? (chosen[taskId] ? [chosen[taskId]!] : []);
  const picked = createMemo<Block | null>(() =>
    many[taskId] ? null : (blocks().find((block) => block.id === chosen[taskId]) ?? null),
  );
  const pickedMany = createMemo(() =>
    (many[taskId] ?? []).map((id) => byId().get(id)).filter((one) => one !== undefined),
  );
  const select = (ids: string[], how: 'hand' | 'lasso' | 'sequence') =>
    batch(() => {
      const known = ids.filter((id) => byId().has(id));
      setChosen(taskId, known.length === 1 ? known[0] : undefined);
      setMany(taskId, known.length > 1 ? known : undefined);
      setPickedHow(taskId, how);
      // Picked anew, a block is what the next message is about again.
      setLeftOut(taskId, undefined);
    });
  const clearSelection = () =>
    batch(() => {
      setChosen(taskId, undefined);
      setMany(taskId, undefined);
      setSequenceFrom(null);
    });

  const [problem, setProblem] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(0);
  /** Grows with every "Tidy up": the chart is then made anew, back in its place. */
  const [tidied, setTidied] = createSignal(1);
  /** How blocks are picked: one at a time, by drawing around them, or from the first to the last along the arrows. */
  const [tool, setTool] = createSignal<'pick' | 'lasso' | 'sequence'>('pick');
  const [sequenceFrom, setSequenceFrom] = createSignal<string | null>(null);
  /** The race being set up: of the whole chart (`null`), or of the blocks picked. */
  const [racing, setRacing] = createSignal<{ ids: string[] | null } | null>(null);
  /** The blocks in "Match with the code". */
  const [matching, setMatching] = createSignal<string[] | null>(null);
  /** The kind of link that dragging from a dot draws in Engineering mode. */
  const [armed, setArmed] = createSignal<LinkKind | null>(null);

  const act = async (work: () => Promise<unknown>) => {
    setPending((count) => count + 1);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setPending((count) => count - 1);
    }
  };
  /** For what sends the agent a message: what was typed in the code is saved first, so the agent works on it. */
  const send = (work: () => Promise<unknown>) =>
    act(async () => {
      await saveAll(taskId);
      await work();
    });

  // ----- what stands in the way of a message to the agent -----

  const busy = () => plan()?.busy ?? null;
  const whyNot = () => {
    const now = busy();
    if (now?.kind === 'build') return `${agentName()} is building “${textOf(now.blockId)}”`;
    if (now) return `${agentName()} is drawing the plan`;
    return canSend() ? undefined : `Wait until ${agentName()} has finished its turn`;
  };
  const cannotSend = () => pending() > 0 || whyNot() !== undefined;

  // ----- who builds what -----

  /** The agents a block can be given to: those here that speak the protocol, so the end of a turn is known. */
  const builders = () => app.agents.filter((agent) => agent.available && agent.speaks !== 'terminal');
  /** Who a block is of: the user for what is theirs, else the agent it is given to, built or proposed by. */
  const whoOf = (block: Block): string | null => {
    if (!inFlow(block.kind) || block.state === 'before') return null;
    if (block.state === 'done' || block.state === 'yours') return 'you';
    if (block.state === 'built' || block.state === 'building' || block.state === 'proposed')
      return block.by ?? block.agent ?? taskAgent();
    return block.agent ?? taskAgent();
  };
  /** A block carries the mark of its agent once the chart has more than one. */
  const marksShown = createMemo(
    () =>
      new Set(
        blocks()
          .map(whoOf)
          .filter((who) => who !== null),
      ).size > 1,
  );
  /** The agent that builds the most of the chart: the one "Give the whole chart to" names. */
  const mainAgent = createMemo(() => {
    const tally = new Map<string, number>();
    for (const block of blocks()) {
      if (!inFlow(block.kind) || block.state === 'before' || block.state === 'built') continue;
      const who = block.agent ?? taskAgent();
      tally.set(who, (tally.get(who) ?? 0) + 1);
    }
    let best = taskAgent();
    for (const [who, count] of tally) if (count > (tally.get(best) ?? 0)) best = who;
    return best;
  });
  /** "Claude, the task's agent · builds 3 · built 2". */
  const agentLine = (agentId: string) => {
    const name = nameOf(agentId, agentId);
    const builds = blocks().filter(
      (block) =>
        inFlow(block.kind) &&
        (block.state === 'planned' || block.state === 'building') &&
        (block.agent ?? taskAgent()) === agentId,
    ).length;
    const built = blocks().filter((block) => block.state === 'built' && block.by === agentId).length;
    const parts = [builds > 0 ? `builds ${builds}` : 'free now'];
    if (built > 0) parts.push(`built ${built}`);
    return `${name}${agentId === taskAgent() ? ', the task’s agent' : ''} · ${parts.join(' · ')}`;
  };
  const giveMenu = (event: MouseEvent, ids: string[] | null) => {
    const button = event.currentTarget as HTMLElement;
    const box = button.getBoundingClientRect();
    const items: MenuItem[] = builders().map((agent) => ({
      group: 'agent',
      label: agentLine(agent.id),
      run: () => act(() => giveBlocks(taskId, ids, agent.id)),
    }));
    openMenuAt({
      x: Math.max(8, Math.min(box.left, window.innerWidth - 340)),
      y: box.bottom + 4,
      rows: arrange(items),
      label: ids ? `Give the ${plural(ids.length, 'block')} to` : 'Give the whole chart to',
      byKeys: event.detail === 0,
      opener: button,
    });
  };

  // ----- the chosen block -----

  let nameBox: HTMLInputElement | undefined;
  const [name, setName] = createSignal('');
  const [details, setDetails] = createSignal('');
  const [members, setMembersTyped] = createSignal('');
  const [after, setAfter] = createSignal('');
  const [label, setLabel] = createSignal('');
  const [linkTo, setLinkTo] = createSignal('');
  const [linkKind, setLinkKind] = createSignal<LinkKind>('call');
  // The boxes show what the plan holds. Typing changes them; the plan changes when the box is left.
  createEffect(
    on(
      () => [picked()?.id, picked()?.text, picked()?.details, (picked()?.members ?? []).join('\n')] as const,
      ([, text, more, listedMembers]) => {
        setName(text ?? '');
        setDetails(more ?? '');
        setMembersTyped(listedMembers);
      },
    ),
  );
  createEffect(
    on(
      () => picked()?.id,
      () => {
        setAfter('');
        setLabel('');
        setLinkTo('');
      },
    ),
  );

  const pick = (id: string) => {
    batch(() => {
      setMany(taskId, undefined);
      setChosen(taskId, chosen[taskId] === id ? undefined : id);
      // Picked anew, a block is what the next message is about again.
      setLeftOut(taskId, undefined);
    });
  };
  /** A click on a block: picks it, adds it with Shift, or ends a sequence. */
  const clicked = (event: MouseEvent, id: string) => {
    if (tool() === 'sequence') {
      const from = sequenceFrom();
      if (!from || from === id) {
        setSequenceFrom(from === id ? null : id);
        select(from === id ? [] : [id], 'sequence');
        return;
      }
      setSequenceFrom(null);
      // eslint-disable-next-line solid/reactivity -- the work of a click: it reads what is current when the answer comes
      void act(async () => select(await sequenceOf(taskId, from, id), 'sequence'));
      return;
    }
    if (event.shiftKey) {
      const now = selection();
      select(now.includes(id) ? now.filter((one) => one !== id) : [...now, id], 'hand');
      return;
    }
    pick(id);
  };

  // ----- joining two blocks by dragging from one to the other -----

  const [join, setJoin] = createSignal<{
    from: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    over: string | null;
  } | null>(null);
  const startJoin = (event: PointerEvent, from: string) => {
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget as HTMLElement;
    const box = handle.getBoundingClientRect();
    const start = { x1: box.left + box.width / 2, y1: box.top + box.height / 2 };
    // The block under the pointer that an arrow can lead to: any step or question but the one it starts from.
    const under = (x: number, y: number) => {
      const found = document
        .elementsFromPoint(x, y)
        .find((one) => one instanceof HTMLElement && one.dataset.block && one.dataset.block !== from);
      return (found as HTMLElement | undefined)?.dataset.block ?? null;
    };
    const move = (moved: PointerEvent) =>
      setJoin({ from, ...start, x2: moved.clientX, y2: moved.clientY, over: under(moved.clientX, moved.clientY) });
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      setJoin(null);
    };
    function end(ended: PointerEvent) {
      const to = under(ended.clientX, ended.clientY);
      stop();
      if (!to) return;
      const kind = engineering() ? armed() : null;
      // The block the arrow leads to is shown next: that is where the arrow gets its label.
      const shown = () => {
        if (!kind) select([to], 'hand');
      };
      void act(() => (kind ? linkBlocks(taskId, from, to, kind) : connectBlocks(taskId, from, to, ''))).then(shown);
    }
    function cancel() {
      stop();
    }
    function key(pressed: KeyboardEvent) {
      if (pressed.key === 'Escape') stop();
    }
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    setJoin({ from, ...start, x2: event.clientX, y2: event.clientY, over: null });
  };
  const rename = (id: string) => {
    select([id], 'hand');
    // The panel of the block is on screen by now; its name is ready to be typed over.
    setTimeout(() => {
      nameBox?.focus();
      nameBox?.select();
    }, 0);
  };

  const add = (kind: BlockKind, afterId: string | null) => {
    // In Engineering mode a new element goes into the component or loop that is picked.
    const at = picked();
    const into = engineering() && at && holds(at.kind) && kind !== 'note' ? at.id : null;
    // eslint-disable-next-line solid/reactivity -- the work of a click: it reads what is current when the block is there
    return act(async () => {
      const id = await addBlock(taskId, kind, afterId);
      if (!id) return;
      if (into && into !== id) await putInside(taskId, id, into);
      rename(id);
    });
  };
  /** A new block comes after the chosen one. A note stands on its own, and so does a block added with none chosen. */
  const anchor = (kind: BlockKind) => {
    const at = picked();
    return inFlow(kind) && at && inFlow(at.kind) ? at : null;
  };

  const saveName = () => {
    const block = picked();
    const typed = name().trim();
    if (!block || typed === block.text) return;
    if (typed === '') return void setName(block.text);
    void act(() => editBlock(taskId, block.id, { text: typed }));
  };
  const saveDetails = () => {
    const block = picked();
    const typed = details().trim();
    if (!block || typed === block.details) return;
    void act(() => editBlock(taskId, block.id, { details: typed }));
  };
  const saveMembers = () => {
    const block = picked();
    const typed = members();
    if (!block || typed === (block.members ?? []).join('\n')) return;
    void act(() => setMembers(taskId, block.id, typed));
  };

  const comesAfter = createMemo(() => arrows().filter((arrow) => arrow.to === picked()?.id));
  /** What the chosen block could come after: every step and question it does not come after yet. */
  const canFollow = createMemo(() => {
    const block = picked();
    if (!block) return [];
    const taken = new Set(comesAfter().map((arrow) => arrow.from));
    return blocks().filter((other) => inFlow(other.kind) && other.id !== block.id && !taken.has(other.id));
  });
  const connect = () => {
    const block = picked();
    const [from, text] = [after(), label()];
    if (!block || !from) return;
    void act(async () => {
      await connectBlocks(taskId, from, block.id, text);
      setAfter('');
      setLabel('');
    });
  };
  /** The links of the chosen element, either way. */
  const linksOf = createMemo(() => links().filter((link) => link.from === picked()?.id || link.to === picked()?.id));
  /** Where the chosen element can stand: a component or a loop that is not inside it. */
  const holders = createMemo(() => {
    const block = picked();
    if (!block) return [];
    const within = (id: string): boolean => {
      let at: string | undefined = id;
      for (let step = 0; at && step < 50; step++) {
        if (at === block.id) return true;
        at = byId().get(at)?.inside;
      }
      return false;
    };
    return blocks().filter((other) => holds(other.kind) && !within(other.id));
  });

  /** What a right click on a block offers: the buttons of its panel, without picking it first. */
  const blockMenu = (event: MouseEvent, block: Block) =>
    showMenu(
      event,
      blockItems(
        block,
        { whyNot: pending() > 0 ? 'Wait until what is under way has ended' : whyNot(), agentName: agentName() },
        {
          rename: () => rename(block.id),
          addAfter: () => add('step', block.id),
          accept: () => act(() => acceptBlock(taskId, block.id)),
          decline: () => act(() => declineBlock(taskId, block.id)),
          build: () => send(() => buildBlock(taskId, block.id)),
          take: () => act(() => takeBlock(taskId, block.id, block.state !== 'yours')),
          remove: () => act(() => removeBlock(taskId, block.id)),
        },
      ),
      block.text,
    );

  const showInEditor = (place: Place) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, place.path, place.line ?? undefined), 0);
  };

  /** One arrow of the chart is dashed and coloured when it leads to a block that waits for a yes. */
  const proposedLine = (to: string) => stateOf(to) === 'proposed';

  const fileLink = (place: Place, words: string) => (
    <a
      class="plan-file"
      href={taskHref(taskId, 'code')}
      onClick={(event) => {
        event.preventDefault();
        showInEditor(place);
      }}
    >
      {place.path}
      {words ? `, ${words}` : ''}
    </a>
  );
  const fileLinks = (block: Block) => <For each={filesOf(block)}>{(one) => fileLink(one.place, one.words)}</For>;

  // ----- matching with the code -----

  const found = (id: string) => matched[taskId]?.found[id];
  const refreshMatch = async (ids: string[]) => {
    const result = await matchBlocks(taskId, ids);
    setMatched(taskId, (was) => ({
      found: { ...(was?.found ?? {}), ...result.found },
      files: result.files,
    }));
  };
  const openMatch = (ids: string[]) => {
    setMatching(ids);
    void act(() => refreshMatch(ids));
  };
  const matchable = () => shown().filter((block) => block.kind !== 'note' && block.state !== 'proposed');
  const saveCode = (block: Block) => async (said: Parameters<typeof setCode>[2]) => {
    await setCode(taskId, block.id, said);
    await refreshMatch([block.id]);
  };
  /** In Engineering mode the panel of an element says where it is in the code, found as it is picked. */
  createEffect(
    on(
      () => [engineering(), picked()?.id] as const,
      ([on, id]) => {
        if (on && id && byId().get(id)?.kind !== 'note' && found(id) === undefined) {
          void refreshMatch([id]).catch(() => {});
        }
      },
    ),
  );

  // ----- the chart -----

  const layout = createMemo(() => layoutPlan({ blocks: blocks(), arrows: arrows() }));
  const boxOf = (id: string) => layout().boxes.find((box) => box.id === id);

  /** An element being dragged in Engineering mode, with what moves with it and how far. */
  const [moving, setMoving] = createSignal<{ ids: string[]; dx: number; dy: number } | null>(null);
  const eng = createMemo(() => {
    const now = moving();
    if (!now) return layoutEngineering({ blocks: blocks(), arrows: arrows(), links: links() });
    const before = layoutEngineering({ blocks: blocks(), arrows: arrows(), links: links() });
    const moved = blocks().map((block) => {
      const box = before.boxes.find((one) => one.id === block.id);
      return now.ids.includes(block.id) && box
        ? { ...block, pos: { x: Math.max(0, box.x + now.dx), y: Math.max(0, box.y + now.dy) } }
        : block;
    });
    return layoutEngineering({ blocks: moved, arrows: arrows(), links: links() });
  });
  const engBox = (id: string) => eng().boxes.find((box) => box.id === id);
  /** The boxes in the order they are drawn, by id: a list that changes only when one comes or goes. */
  const engIds = createMemo(() => eng().boxes.map((box) => box.id), [], {
    equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
  });
  /** Where a block stands in the mode on screen. */
  const placeOf = (id: string) => (engineering() ? engBox(id) : boxOf(id));

  /** Everything inside an element, however deep. */
  const heldBy = (id: string): string[] => {
    const inner = blocks().filter((block) => block.inside === id);
    return inner.flatMap((block) => [block.id, ...heldBy(block.id)]);
  };
  let justMoved = false;
  const startMove = (event: PointerEvent, id: string) => {
    if (!engineering() || event.button !== 0 || tool() !== 'pick') return;
    // The element moves, not the whole picture.
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    const box = engBox(id);
    if (!box) return;
    const scale = target.getBoundingClientRect().width / box.w || 1;
    const start = { x: event.clientX, y: event.clientY };
    const held = heldBy(id);
    // A container that holds something is drawn around it: moving it moves what it holds.
    const ids = held.length > 0 ? held : [id];
    let moved = false;
    const move = (now: PointerEvent) => {
      const dx = (now.clientX - start.x) / scale;
      const dy = (now.clientY - start.y) / scale;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      if (!moved) target.setPointerCapture(now.pointerId);
      moved = true;
      setMoving({ ids, dx, dy });
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      const now = moving();
      if (!moved || !now) return setMoving(null);
      justMoved = true;
      setTimeout(() => (justMoved = false), 0);
      const placed = ids.map((one) => engBox(one)).filter((one) => one !== undefined && !one.container);
      void act(async () => {
        for (const one of placed) await placeBlock(taskId, one!.id, Math.round(one!.x), Math.round(one!.y));
      }).finally(() => setMoving(null));
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  // ----- the lasso -----

  let chartFrame: HTMLDivElement | undefined;
  const [lasso, setLasso] = createSignal<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  /** The blocks under a point, or inside a rectangle of the window, as their buttons are drawn now. */
  const blocksIn = (rect: { left: number; top: number; right: number; bottom: number }) =>
    [...(chartFrame?.querySelectorAll<HTMLElement>('[data-block]') ?? [])]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        return box.left < rect.right && rect.left < box.right && box.top < rect.bottom && rect.top < box.bottom;
      })
      .map((element) => element.dataset.block!)
      .filter((id) => !holds(byId().get(id)?.kind ?? 'step'));
  const startLasso = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const layer = event.currentTarget as HTMLElement;
    layer.setPointerCapture(event.pointerId);
    const at = { x1: event.clientX, y1: event.clientY };
    setLasso({ ...at, x2: at.x1, y2: at.y1 });
    const move = (now: PointerEvent) => setLasso({ ...at, x2: now.clientX, y2: now.clientY });
    const end = (ended: PointerEvent) => {
      layer.removeEventListener('pointermove', move);
      layer.removeEventListener('pointerup', end);
      layer.removeEventListener('pointercancel', cancel);
      const rect = lasso();
      setLasso(null);
      if (!rect) return;
      const small = Math.hypot(rect.x2 - rect.x1, rect.y2 - rect.y1) < 4;
      // A click without a drag picks the block under it, as in Pick.
      const ids = blocksIn({
        left: Math.min(rect.x1, rect.x2) - (small ? 0 : 0),
        top: Math.min(rect.y1, rect.y2),
        right: Math.max(rect.x1, rect.x2) + (small ? 1 : 0),
        bottom: Math.max(rect.y1, rect.y2) + (small ? 1 : 0),
      });
      if (small) {
        const id = ids[ids.length - 1];
        if (id) clicked(ended, id);
        else clearSelection();
        return;
      }
      select(ended.shiftKey ? [...new Set([...selection(), ...ids])] : ids, 'lasso');
    };
    const cancel = () => {
      layer.removeEventListener('pointermove', move);
      layer.removeEventListener('pointerup', end);
      layer.removeEventListener('pointercancel', cancel);
      setLasso(null);
    };
    layer.addEventListener('pointermove', move);
    layer.addEventListener('pointerup', end);
    layer.addEventListener('pointercancel', cancel);
  };

  /** The frame around the blocks picked together, in the units of the chart. */
  const selectionFrame = createMemo(() => {
    const ids = many[taskId];
    if (!ids) return null;
    const boxes = ids.map(placeOf).filter((box) => box !== undefined);
    if (boxes.length < 2) return null;
    const left = Math.min(...boxes.map((box) => box.x)) - 10;
    const top = Math.min(...boxes.map((box) => box.y)) - 10;
    return {
      left,
      top,
      width: Math.max(...boxes.map((box) => box.x + box.w)) + 10 - left,
      height: Math.max(...boxes.map((box) => box.y + box.h)) + 10 - top,
    };
  });
  const selectionWords = () => {
    const count = many[taskId]?.length ?? 0;
    const how = pickedHow[taskId];
    return `${count} blocks selected${how === 'sequence' ? ' · a sequence' : how === 'lasso' ? ' · by lasso' : ''}`;
  };

  // ----- the tip of a block -----

  const tipId = createUniqueId();
  const [tip, setTip] = createSignal<{ id: string; at: DOMRect } | null>(null);
  const showTip = (event: Event, id: string) => {
    if (join() || moving() || lasso()) return;
    setTip({ id, at: (event.currentTarget as HTMLElement).getBoundingClientRect() });
  };
  const hideTip = () => setTip(null);

  // Escape lets go of what is picked, a lasso, a sequence half made, and the tip.
  onMount(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || openMenu()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (tip()) return hideTip();
      if (racing()) return setRacing(null);
      if (selection().length > 0 || sequenceFrom()) clearSelection();
    };
    window.addEventListener('keydown', key);
    onCleanup(() => window.removeEventListener('keydown', key));
  });

  // ----- what is drawn of a block -----

  /** A step, a question or a note, where the mode puts it. */
  const FlowBlock = (one: { block: Block; box: { x: number; y: number; w: number; h: number } }) => {
    const block = () => one.block;
    const status = () => (matching() ? codeStatus(block(), found(block().id)) : null);
    return (
      <button
        type="button"
        class={`map-step plan-block ${block().kind} ${block().state}`}
        data-box="true"
        data-block={block().kind === 'note' ? undefined : block().id}
        classList={{
          'join-target': join()?.over === block().id,
          'sequence-from': sequenceFrom() === block().id,
          chosen: selection().includes(block().id),
        }}
        style={{
          left: `${one.box.x}px`,
          top: `${one.box.y}px`,
          width: `${one.box.w}px`,
          height: `${one.box.h}px`,
        }}
        aria-pressed={selection().includes(block().id)}
        aria-label={describeBlock(block(), { blocks: blocks(), arrows: arrows() })}
        aria-describedby={tip()?.id === block().id ? tipId : undefined}
        onClick={(event) => {
          if (justMoved) return;
          clicked(event, block().id);
        }}
        onDblClick={() => rename(block().id)}
        onContextMenu={(event) => blockMenu(event, block())}
        onPointerDown={(event) => startMove(event, block().id)}
        onMouseEnter={(event) => showTip(event, block().id)}
        onMouseLeave={hideTip}
        onFocus={(event) => showTip(event, block().id)}
        onBlur={hideTip}
      >
        <Show when={block().kind === 'ask'}>
          <svg
            class="plan-diamond"
            viewBox={`0 0 ${one.box.w} ${one.box.h}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <polygon
              points={`${one.box.w / 2},1 ${one.box.w - 1},${one.box.h / 2} ${one.box.w / 2},${one.box.h - 1} 1,${one.box.h / 2}`}
            />
          </svg>
        </Show>
        <span class="plan-block-name">
          <Show when={block().kind !== 'note' && indicators()}>
            <StatusMark state={block().state} />
          </Show>
          <Show when={numbers().get(block().id)}>
            <span class="plan-num" aria-hidden="true">
              {numbers().get(block().id)}
            </span>
          </Show>
          <span class="map-step-text">{block().text}</span>
        </span>
        <Show when={indicators() && !matching() && whoOf(block()) && (marksShown() || block().state === 'done')}>
          <span class="plan-agent-mark">
            <Chip agentId={whoOf(block())!} short={shortOf(whoOf(block()))} flat />
          </span>
        </Show>
        <Show when={indicators() && status()}>
          <CodeMark status={status()!} />
        </Show>
      </button>
    );
  };

  /** An element of Engineering mode: a class, an interface, a component, a loop, a system outside. */
  const Element = (one: { block: Block; box: { x: number; y: number; w: number; h: number; container: boolean } }) => {
    const block = () => one.block;
    const status = () => (matching() || picked()?.id === block().id ? codeStatus(block(), found(block().id)) : null);
    return (
      <button
        type="button"
        class={`plan-el ${block().kind}`}
        data-box="true"
        data-block={block().id}
        classList={{
          container: one.box.container,
          'join-target': join()?.over === block().id,
          chosen: selection().includes(block().id),
        }}
        style={{
          left: `${one.box.x}px`,
          top: `${one.box.y}px`,
          width: `${one.box.w}px`,
          height: `${one.box.h}px`,
        }}
        aria-pressed={selection().includes(block().id)}
        aria-label={`${kindWord[block().kind]}: ${block().text}.`}
        aria-describedby={tip()?.id === block().id ? tipId : undefined}
        onClick={(event) => {
          if (justMoved) return;
          clicked(event, block().id);
        }}
        onDblClick={() => rename(block().id)}
        onPointerDown={(event) => startMove(event, block().id)}
        onMouseEnter={(event) => showTip(event, block().id)}
        onMouseLeave={hideTip}
        onFocus={(event) => showTip(event, block().id)}
        onBlur={hideTip}
      >
        <Switch>
          <Match when={block().kind === 'loop'}>
            <span class="plan-el-head">
              <span class="plan-el-tag">loop</span>
              <span class="m">[{block().text}]</span>
            </span>
          </Match>
          <Match when={block().kind === 'component'}>
            <span class="plan-el-head">
              <span class="plan-kind-pic component" aria-hidden="true" />
              <span class="m">{block().text}</span>
            </span>
          </Match>
          <Match when={true}>
            <span class="plan-el-title">
              <Show when={stereotype[block().kind]}>
                <span class="plan-el-stereo">{stereotype[block().kind]}</span>
              </Show>
              <span class="plan-el-name">{block().text}</span>
            </span>
            <Show when={(block().members ?? []).length > 0}>
              <span class="plan-el-members">
                <For each={block().members}>{(member) => <span>{member}</span>}</For>
              </span>
            </Show>
          </Match>
        </Switch>
        <Show when={indicators() && status()}>
          <CodeMark status={status()!} />
        </Show>
      </button>
    );
  };

  /** The dot on a block's side: dragging from it to another block joins them. */
  const Handle = (one: { id: string; box: { x: number; y: number; w: number; h: number } }) => (
    <span
      class="plan-handle"
      classList={{ on: join()?.from === one.id }}
      data-box="true"
      data-handle={one.id}
      aria-hidden="true"
      title={
        engineering() && armed()
          ? `Drag to another element to draw ${linkWords[armed()!].name.toLowerCase()}`
          : 'Drag to another block to connect them'
      }
      style={{ left: `${one.box.x + one.box.w - 7}px`, top: `${one.box.y + one.box.h / 2 - 7}px` }}
      onPointerDown={(event) => startJoin(event, one.id)}
    />
  );

  const linePrefix = createUniqueId();

  return (
    <section class="center plan-view" aria-label="Plan of this task" classList={{ bare: !indicators() }}>
      <div class="plan-head">
        <p class="plan-head-line">
          <strong>{plan() ? doneLine(plan()!.counts) : 'Reading the plan'}</strong>
          <Show when={busy()}>
            {(now) => (
              <span class="plan-head-busy">
                {' · '}
                {now().kind === 'build'
                  ? `${agentName()} is building “${textOf((now() as { blockId: string }).blockId)}”`
                  : `${agentName()} is ${now().kind === 'draw' ? 'drawing the code' : 'drafting the plan'}`}
              </span>
            )}
          </Show>
          <Show when={!busy() && (plan()?.counts.planned ?? 0) > 0}>
            <span class="plan-head-busy"> · Give the rest to an agent, or race them</span>
          </Show>
        </p>
        <button
          type="button"
          role="switch"
          class="plan-switch"
          aria-checked={indicators()}
          title="Hides the marks of how each block stands, who builds it and where it is in the code. Pointing at a block still says it."
          onClick={() => showIndicators(!indicators())}
        >
          <span class="plan-switch-track" aria-hidden="true">
            <span />
          </span>
          Show indicators
        </button>
        <label class="plan-only">
          <input
            type="checkbox"
            checked={plan()?.only ?? true}
            onChange={(event) => {
              const on = event.currentTarget.checked;
              void act(() => setOnlyPlan(taskId, on));
            }}
          />
          Agents build only what is in the plan
        </label>
      </div>

      <div class="plan-tools">
        <div class="plan-seg" role="group" aria-label="How the chart is drawn">
          <button type="button" aria-pressed={!engineering()} onClick={() => setMode('simple')}>
            Simple
          </button>
          <button
            type="button"
            aria-pressed={engineering()}
            title="Classes, interfaces, components, loops and systems outside, with links that say what each is to the other"
            onClick={() => setMode('engineering')}
          >
            Engineering
          </button>
        </div>
        <Show when={!engineering()}>
          <div class="plan-add" role="group" aria-label="Add to the plan">
            <For each={kinds}>
              {(entry) => (
                <button
                  type="button"
                  class="btn small"
                  title={
                    anchor(entry.kind)
                      ? `Adds ${entry.what} after “${anchor(entry.kind)!.text}”`
                      : `Adds ${entry.what} that stands on its own`
                  }
                  onClick={() => void add(entry.kind, anchor(entry.kind)?.id ?? null)}
                >
                  {kindIcon[entry.kind]!()}
                  {entry.word}
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="plan-seg" role="group" aria-label="Pick blocks">
          <button
            type="button"
            aria-pressed={tool() === 'pick'}
            title="Click a block to pick it; Shift-click picks more"
            onClick={() => {
              setTool('pick');
              setSequenceFrom(null);
            }}
          >
            Pick
          </button>
          <button
            type="button"
            aria-pressed={tool() === 'lasso'}
            title="Draw around blocks to pick them"
            onClick={() => {
              setTool('lasso');
              setSequenceFrom(null);
            }}
          >
            Lasso
          </button>
          <button
            type="button"
            aria-pressed={tool() === 'sequence'}
            title="Click the first block, then the last: every block on the way between them along the arrows is picked"
            onClick={() => setTool('sequence')}
          >
            Sequence
          </button>
        </div>
        <div class="plan-go">
          <button
            type="button"
            class="btn small"
            aria-haspopup="menu"
            disabled={builders().length === 0}
            onClick={(event) => giveMenu(event, null)}
          >
            Give the whole chart to
            <Chip agentId={mainAgent()} short={shortOf(mainAgent())} flat />
            {nameOf(mainAgent(), agentName())}
            <span aria-hidden="true">▾</span>
          </button>
          <button
            type="button"
            class="btn small"
            aria-expanded={racing()?.ids === null}
            disabled={builders().length < 2}
            title={
              builders().length < 2
                ? 'A race needs two agents or more on this computer'
                : 'Two or more agents build the whole chart, each in its own copy of the code. You keep the result you like.'
            }
            onClick={() => setRacing(racing()?.ids === null ? null : { ids: null })}
          >
            Race agents on the chart
          </button>
          <button
            type="button"
            class="btn plan-next"
            disabled={cannotSend() || !plan()?.next}
            title={
              whyNot() ??
              plan()?.nextWhy ??
              `Builds “${textOf(plan()?.next ?? '')}”${(() => {
                const next = byId().get(plan()?.next ?? '');
                return next?.agent && next.agent !== taskAgent() ? `, with ${nameOf(next.agent)}` : '';
              })()}`
            }
            onClick={() => void send(() => buildBlock(taskId))}
          >
            Build the next block
          </button>
        </div>
      </div>

      <div class="plan-legend" aria-label="What the blocks look like">
        <Show
          when={matching()}
          fallback={
            <>
              <Show when={indicators()}>
                <For each={legend}>
                  {(entry) => (
                    <span>
                      <StatusMark state={entry.state} />
                      <Show when={entry.state === 'done'}>
                        <Chip agentId="you" short="You" flat />
                      </Show>
                      {entry.word}
                    </span>
                  )}
                </For>
                <Show when={marksShown()}>
                  <span>
                    <Chip agentId={taskAgent()} short={shortOf(taskAgent())} flat />
                    Who builds it
                  </span>
                </Show>
              </Show>
              <Show when={!indicators()}>
                <span class="fine">Indicators are off. Point at a block for how it stands.</span>
              </Show>
            </>
          }
        >
          <span class="fine">Where each block is in the code:</span>
          <For each={codeLegend}>
            {(entry) => (
              <span>
                <CodeMark status={entry.status} />
                {entry.word}
              </span>
            )}
          </For>
        </Show>
        <div class="grow" />
        <Show when={matching()}>
          <button type="button" class="btn small ghost" onClick={() => openMatch(matchable().map((block) => block.id))}>
            Match the whole chart
          </button>
        </Show>
        <button
          type="button"
          class="btn small ghost"
          disabled={cannotSend()}
          title={whyNot() ?? `Asks ${agentName()} for a plan of this task. You say yes to each block.`}
          onClick={() => void send(() => draftPlan(taskId, 'issue'))}
        >
          Draft from the issue
        </button>
        <button
          type="button"
          class="btn small ghost"
          disabled={cannotSend()}
          title={whyNot() ?? `Asks ${agentName()} to draw what the code does now.`}
          onClick={() => void send(() => draftPlan(taskId, 'code'))}
        >
          Draw from the code
        </button>
        <button
          type="button"
          class="btn small ghost"
          title="The chart lays itself out. This puts it back in its place after you dragged it."
          onClick={() => setTidied((count) => count + 1)}
        >
          Tidy up
        </button>
      </div>

      <Show when={problem()}>
        <p class="banner danger" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={plan()?.problem}>
        <p class="banner danger" role="alert">
          <span class="grow">{plan()!.problem}</span>
          <button type="button" class="btn tiny" onClick={() => void act(() => dismissPlanProblem(taskId))}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={busy() && busy()!.kind !== 'build'}>
        <p class="banner" role="status">
          <span class="grow">
            Waiting for {agentName()} to {busy()!.kind === 'draw' ? 'draw the code' : 'draft the plan'}. What it draws
            arrives here.
          </span>
        </p>
      </Show>
      <Show when={waiting() > 0}>
        <p class="banner plan-waits">
          <span class="grow">
            {waiting() === 1 ? '1 block waits' : `${waiting()} blocks wait`} for your yes. {agentName()} builds nothing
            that is not in the plan yet.
          </span>
          <button type="button" class="btn tiny" onClick={() => void act(() => acceptBlock(taskId))}>
            Add all to the plan
          </button>
          <button type="button" class="btn tiny ghost" onClick={() => void act(() => declineBlock(taskId))}>
            Turn all down
          </button>
        </p>
      </Show>
      <Show when={!engineering() && elements().length + links().length > 0}>
        <p class="plan-hidden-note fine">
          Engineering mode adds {plural(elements().length, 'element')} and {plural(links().length, 'link')} beside the
          flow. Simple shows the flow alone, laid out as before.
          <button type="button" class="link" onClick={() => setMode('engineering')}>
            Show them
          </button>
        </p>
      </Show>
      <Show when={tool() === 'sequence'}>
        <p class="plan-hidden-note fine" role="status">
          {sequenceFrom()
            ? `From “${textOf(sequenceFrom()!)}”: now click the last block.`
            : 'Sequence: click the first block, then the last.'}
        </p>
      </Show>
      <Show when={racing()}>
        {(race) => (
          <RacePicker taskId={taskId} blockIds={race().ids} taskAgent={taskAgent()} onClose={() => setRacing(null)} />
        )}
      </Show>

      <div class="plan-body" classList={{ engineering: engineering() }}>
        <Show when={engineering()}>
          <Palette
            armed={armed()}
            onArm={setArmed}
            onAdd={(kind) => void add(kind, inFlow(kind) ? (anchor(kind)?.id ?? null) : null)}
          />
        </Show>
        <div
          class="plan-chart"
          ref={chartFrame}
          classList={{ lassoing: tool() === 'lasso' }}
          onContextMenu={(event) =>
            showMenu(
              event,
              planGroundItems({
                add: (kind) => add(kind, anchor(kind)?.id ?? null),
                tidy: () => setTidied((count) => count + 1),
              }),
              'Plan',
            )
          }
        >
          <Show
            when={shown().length > 0}
            fallback={
              <p class="map-note">
                {plan()
                  ? engineering()
                    ? 'Nothing is drawn yet. Add a step or an element from the palette.'
                    : `Nothing is planned yet. Add a step, or let ${agentName()} draft the plan from the issue.`
                  : 'Reading the plan'}
              </p>
            }
          >
            <Show when={tidied()} keyed>
              {(_round) => (
                <Show
                  when={engineering()}
                  fallback={
                    <Stage width={layout().width} height={layout().height} label="The plan as a flow chart">
                      <Lines
                        width={layout().width}
                        height={layout().height}
                        paths={layout()
                          .lines.filter((line) => !proposedLine(line.to))
                          .map((line) => line.d)}
                      />
                      {/* The arrows to what is only proposed are drawn apart, so they can look apart. */}
                      <div class="plan-lines-proposed">
                        <Lines
                          width={layout().width}
                          height={layout().height}
                          paths={layout()
                            .lines.filter((line) => proposedLine(line.to))
                            .map((line) => line.d)}
                        />
                      </div>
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
                      <Show when={selectionFrame()}>
                        {(frame) => (
                          <div
                            class="plan-selection"
                            style={{
                              left: `${frame().left}px`,
                              top: `${frame().top}px`,
                              width: `${frame().width}px`,
                              height: `${frame().height}px`,
                            }}
                          >
                            <span>{selectionWords()}</span>
                          </div>
                        )}
                      </Show>
                      <For each={shown()}>
                        {(block) => (
                          <Show when={boxOf(block.id)}>{(box) => <FlowBlock block={block} box={box()} />}</Show>
                        )}
                      </For>
                      {/* Dragging from the dot on a block's side to another block joins them. The panel of a block
                      does the same from the keyboard, so the dots are left out of the tab order. */}
                      <For each={shown().filter((block) => inFlow(block.kind))}>
                        {(block) => <Show when={boxOf(block.id)}>{(box) => <Handle id={block.id} box={box()} />}</Show>}
                      </For>
                      <For each={layout().plus}>
                        {(plus) => (
                          <button
                            type="button"
                            class="plan-plus"
                            data-box="true"
                            style={{ left: `${plus.x}px`, top: `${plus.y}px` }}
                            aria-label={`Add a step after ${textOf(plus.after)}`}
                            title={`Add a step after “${textOf(plus.after)}”`}
                            onClick={() => void add('step', plus.after)}
                          >
                            <Icon.Plus />
                          </button>
                        )}
                      </For>
                    </Stage>
                  }
                >
                  <Stage width={eng().width} height={eng().height} label="The plan in Engineering mode" tallest={640}>
                    <svg
                      class="plan-eng-lines"
                      width={eng().width}
                      height={eng().height}
                      viewBox={`0 0 ${eng().width} ${eng().height}`}
                      aria-hidden="true"
                    >
                      <LinkMarkers prefix={linePrefix} />
                      <For each={eng().lines}>
                        {(line) => (
                          <>
                            <line
                              class={`plan-link ${line.kind}`}
                              classList={{ proposed: line.kind === 'flow' && proposedLine(line.to) }}
                              x1={line.x1}
                              y1={line.y1}
                              x2={line.x2}
                              y2={line.y2}
                              marker-start={endsOf(line.kind, linePrefix).start}
                              marker-end={endsOf(line.kind, linePrefix).end}
                            />
                            <Show when={line.label || line.kind !== 'flow'}>
                              <text
                                class="plan-link-label"
                                x={(line.x1 + line.x2) / 2 + 6}
                                y={(line.y1 + line.y2) / 2 - 6}
                              >
                                {line.label ?? (line.kind === 'flow' ? '' : linkWords[line.kind].verb)}
                              </text>
                            </Show>
                          </>
                        )}
                      </For>
                    </svg>
                    <Show when={selectionFrame()}>
                      {(frame) => (
                        <div
                          class="plan-selection"
                          style={{
                            left: `${frame().left}px`,
                            top: `${frame().top}px`,
                            width: `${frame().width}px`,
                            height: `${frame().height}px`,
                          }}
                        >
                          <span>{selectionWords()}</span>
                        </div>
                      )}
                    </Show>
                    {/* By id, so a box that moves is the same button all along: a drag keeps hold of it. */}
                    <For each={engIds()}>
                      {(id) => (
                        <Show when={byId().get(id) && engBox(id)}>
                          <Show
                            when={inSimple(byId().get(id)!.kind)}
                            fallback={<Element block={byId().get(id)!} box={engBox(id)!} />}
                          >
                            <FlowBlock block={byId().get(id)!} box={engBox(id)!} />
                          </Show>
                        </Show>
                      )}
                    </For>
                    <For each={engIds().filter((id) => byId().get(id)?.kind !== 'note')}>
                      {(id) => (
                        <Show when={engBox(id)}>
                          <Handle id={id} box={engBox(id)!} />
                        </Show>
                      )}
                    </For>
                  </Stage>
                </Show>
              )}
            </Show>
          </Show>
          <Show when={tool() === 'lasso'}>
            <div
              class="plan-lasso-layer"
              role="presentation"
              title="Draw around blocks to pick them"
              onPointerDown={startLasso}
            />
          </Show>
        </div>

        <Switch
          fallback={
            <section class="plan-detail" aria-label="The selected block">
              <h2>No block is picked</h2>
              <p class="fine">
                Pick a block to say what it should do and what it comes after, to build it, or to take it for yourself.
                Shift-click, the lasso or a sequence picks several, to give them to an agent at once.
              </p>
            </section>
          }
        >
          <Match when={matching()}>
            {(ids) => (
              <section class="plan-detail plan-match" aria-label="Match with the code">
                <div class="plan-detail-head">
                  <span class="plan-match-count">
                    {plural(ids().length, 'block')}
                    <Show when={ids().length <= 8}>
                      {' · '}
                      {listed(ids().map((id) => String(numbers().get(id) ?? textOf(id))))}
                    </Show>
                  </span>
                  <button type="button" class="btn tiny ghost" onClick={() => setMatching(null)}>
                    Done matching
                  </button>
                </div>
                <h2>Match with the code</h2>
                <p class="fine">
                  Here is where each block seems to be. Say yes, pick the place yourself, or say it is not written yet.
                  Matching only links a block to its lines; nothing in the code changes.
                </p>
                <For
                  each={ids()
                    .map((id) => byId().get(id))
                    .filter((one) => one !== undefined)}
                >
                  {(block) => (
                    <MatchCard
                      block={block!}
                      number={numbers().get(block!.id)}
                      found={found(block!.id)}
                      files={matched[taskId]?.files ?? []}
                      act={act}
                      save={saveCode(block!)}
                      open={showInEditor}
                    />
                  )}
                </For>
                <p class="fine plan-match-how">
                  How the app finds the place: a block an agent built keeps the lines it was built in, and one drawn
                  from the code keeps the place the agent named. For the rest the app reads the block’s words, looks for
                  definitions with the same names in the files this task changed and the files the plan names, then for
                  code that holds the words, and puts the lines this task changed first.
                </p>
              </section>
            )}
          </Match>
          <Match when={pickedMany().length > 1}>
            <section class="plan-detail" aria-label="The selected blocks">
              <div class="plan-detail-head">
                <h2>{plural(pickedMany().length, 'block')} selected</h2>
                <span class="plan-state">
                  {pickedHow[taskId] === 'sequence'
                    ? 'A sequence'
                    : pickedHow[taskId] === 'lasso'
                      ? 'By lasso'
                      : 'Picked'}
                </span>
              </div>
              <ol class="plan-picked-list">
                <For each={pickedMany()}>
                  {(block) => (
                    <li>
                      <Show when={inFlow(block!.kind)}>
                        <StatusMark state={block!.state} />
                      </Show>
                      <span class="plan-num">{numbers().get(block!.id) ?? ''}</span>
                      {block!.text}
                    </li>
                  )}
                </For>
              </ol>
              <div class="plan-actions">
                <button
                  type="button"
                  class="btn primary"
                  aria-haspopup="menu"
                  disabled={builders().length === 0}
                  onClick={(event) => giveMenu(event, many[taskId] ?? [])}
                >
                  Give them to…
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={builders().length < 2}
                  onClick={() => setRacing({ ids: many[taskId] ?? [] })}
                >
                  Race agents on it
                </button>
                <button
                  type="button"
                  class="btn"
                  onClick={() => void act(() => markDone(taskId, many[taskId] ?? [], true))}
                >
                  Done by me
                </button>
                <Show when={pickedMany().some((block) => block!.state === 'done')}>
                  <button
                    type="button"
                    class="btn ghost"
                    onClick={() => void act(() => markDone(taskId, many[taskId] ?? [], false))}
                  >
                    Not done by me
                  </button>
                </Show>
                <button type="button" class="btn" onClick={() => openMatch(many[taskId] ?? [])}>
                  Match with the code
                </button>
                <button type="button" class="btn ghost" onClick={clearSelection}>
                  Clear the selection
                </button>
              </div>
              <span class="fine">
                A block given to another agent than the task’s is built by that agent: when it is its turn, the task is
                handed to it, with the conversation so far. Esc clears the selection.
              </span>
            </section>
          </Match>
          <Match when={picked()}>
            {(block) => (
              <section class="plan-detail" aria-label="The selected block">
                <div class="plan-detail-head">
                  <h2>{block().text}</h2>
                  <Show when={inFlow(block().kind)} fallback={<span class="plan-state">{kindWord[block().kind]}</span>}>
                    <span class="plan-state">
                      <StatusMark state={block().state} />
                      {stateWord(block().state)}
                    </span>
                  </Show>
                </div>

                <div class="plan-field">
                  <label for={`plan-name-${taskId}`}>Name</label>
                  <input
                    id={`plan-name-${taskId}`}
                    class="field"
                    ref={nameBox}
                    maxLength={block().kind === 'note' ? 200 : 60}
                    disabled={block().state === 'building'}
                    value={name()}
                    onInput={(event) => setName(event.currentTarget.value)}
                    onChange={saveName}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                </div>
                <Show when={hasMembers(block().kind)}>
                  <div class="plan-field">
                    <label for={`plan-members-${taskId}`}>Fields and methods, one to a line</label>
                    <textarea
                      id={`plan-members-${taskId}`}
                      class="m"
                      rows="4"
                      value={members()}
                      onInput={(event) => setMembersTyped(event.currentTarget.value)}
                      onChange={saveMembers}
                    />
                  </div>
                </Show>
                <div class="plan-field">
                  <label for={`plan-details-${taskId}`}>
                    {block().kind === 'note'
                      ? 'More about it'
                      : inFlow(block().kind)
                        ? 'What this block should do'
                        : 'What it is for'}
                  </label>
                  <textarea
                    id={`plan-details-${taskId}`}
                    rows="3"
                    maxLength={1000}
                    placeholder="Say more, when the name is not enough"
                    disabled={block().state === 'building'}
                    value={details()}
                    onInput={(event) => setDetails(event.currentTarget.value)}
                    onChange={saveDetails}
                  />
                </div>

                <Show when={inFlow(block().kind)}>
                  <div class="plan-field" role="group" aria-label="What it comes after">
                    <span class="plan-field-title">Comes after</span>
                    <For each={comesAfter()} fallback={<span class="fine">Nothing yet. It stands on its own.</span>}>
                      {(arrow) => (
                        <div class="plan-arrow">
                          <span class="grow">{textOf(arrow.from)}</span>
                          <input
                            class="field"
                            maxLength={12}
                            placeholder="label"
                            aria-label={`Label on the arrow from ${textOf(arrow.from)}`}
                            value={arrow.label ?? ''}
                            onChange={(event) => {
                              const typed = event.currentTarget.value;
                              void act(() => connectBlocks(taskId, arrow.from, block().id, typed));
                            }}
                          />
                          <button
                            type="button"
                            class="btn tiny"
                            aria-label={`Disconnect from ${textOf(arrow.from)}`}
                            onClick={() => void act(() => disconnectBlocks(taskId, arrow.from, block().id))}
                          >
                            Disconnect
                          </button>
                        </div>
                      )}
                    </For>
                    <Show when={canFollow().length > 0}>
                      <div class="plan-arrow">
                        <select
                          class="pick grow"
                          aria-label="Connect it after"
                          value={after()}
                          onChange={(event) => setAfter(event.currentTarget.value)}
                        >
                          <option value="">Pick a block</option>
                          <For each={canFollow()}>{(other) => <option value={other.id}>{other.text}</option>}</For>
                        </select>
                        <input
                          class="field"
                          maxLength={12}
                          placeholder="yes, no"
                          aria-label="Label on the new arrow"
                          value={label()}
                          onInput={(event) => setLabel(event.currentTarget.value)}
                        />
                        <button type="button" class="btn tiny" disabled={!after()} onClick={connect}>
                          Connect
                        </button>
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={engineering() && block().kind !== 'note'}>
                  <div class="plan-field">
                    <label for={`plan-inside-${taskId}`}>Stands inside</label>
                    <select
                      id={`plan-inside-${taskId}`}
                      class="pick"
                      value={block().inside ?? ''}
                      onChange={(event) => {
                        const into = event.currentTarget.value || null;
                        void act(() => putInside(taskId, block().id, into));
                      }}
                    >
                      <option value="">Nothing</option>
                      <For each={holders()}>
                        {(other) => (
                          <option value={other.id}>
                            {kindWord[other.kind]} {other.text}
                          </option>
                        )}
                      </For>
                    </select>
                  </div>
                  <div class="plan-field" role="group" aria-label="Its links">
                    <span class="plan-field-title">Links</span>
                    <For each={linksOf()} fallback={<span class="fine">None yet.</span>}>
                      {(link) => (
                        <div class="plan-arrow">
                          <span class="grow">
                            {textOf(link.from)} <em>{linkWords[link.kind].verb}</em> {textOf(link.to)}
                          </span>
                          <button
                            type="button"
                            class="btn tiny"
                            aria-label={`Remove the link: ${textOf(link.from)} ${linkWords[link.kind].verb} ${textOf(link.to)}`}
                            onClick={() => void act(() => unlinkBlocks(taskId, link.from, link.to, link.kind))}
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </For>
                    <div class="plan-arrow">
                      <select
                        class="pick"
                        aria-label="Kind of link"
                        value={linkKind()}
                        onChange={(event) => setLinkKind(event.currentTarget.value as LinkKind)}
                      >
                        <For each={LINK_KINDS}>
                          {(kind) => (
                            <option value={kind}>
                              {linkWords[kind].verb} ({linkWords[kind].name.toLowerCase()})
                            </option>
                          )}
                        </For>
                      </select>
                      <select
                        class="pick grow"
                        aria-label="Link it to"
                        value={linkTo()}
                        onChange={(event) => setLinkTo(event.currentTarget.value)}
                      >
                        <option value="">Pick an element</option>
                        <For each={blocks().filter((other) => other.kind !== 'note' && other.id !== block().id)}>
                          {(other) => <option value={other.id}>{other.text}</option>}
                        </For>
                      </select>
                      <button
                        type="button"
                        class="btn tiny"
                        disabled={!linkTo()}
                        onClick={() =>
                          void act(async () => {
                            await linkBlocks(taskId, block().id, linkTo(), linkKind());
                            setLinkTo('');
                          })
                        }
                      >
                        Link
                      </button>
                    </div>
                  </div>
                </Show>

                <Show when={block().state === 'built' || block().files.length > 0 || block().state === 'done'}>
                  <dl class="plan-facts">
                    <Show when={block().state === 'built'}>
                      <dt>Built in</dt>
                      <dd class="plan-files">
                        <Show when={block().files.length > 0} fallback="No file changed in that turn.">
                          {fileLinks(block())}
                        </Show>
                      </dd>
                      <Show when={block().how || block().added !== undefined}>
                        <dt>How</dt>
                        <dd>
                          <Show when={block().how}>
                            <span class="plan-file">{block().how}</span>{' '}
                          </Show>
                          <Show when={block().added !== undefined}>
                            <span class="plan-tip-added">+{block().added}</span>{' '}
                            <span class="plan-tip-removed">−{block().removed ?? 0}</span>
                          </Show>
                        </dd>
                      </Show>
                      <dt>Proved by</dt>
                      <dd class="plan-files">
                        <For each={proofOf(block()).tests}>{(test) => <span>The test “{test}”</span>}</For>
                        <For each={proofOf(block()).files}>{(place) => fileLink(place, '')}</For>
                        <Show when={proofOf(block()).tests.length + proofOf(block()).files.length === 0}>
                          No test was named, and that turn changed no test.
                        </Show>
                      </dd>
                      <dt>Built by</dt>
                      <dd class="plan-by">
                        <Chip agentId={block().by ?? ''} short={shortOf(block().by)} flat />
                        {block().byName ?? agentName()}
                        <Show when={block().at}>, {ago(block().at!)}</Show>
                      </dd>
                    </Show>
                    <Show when={block().state === 'done'}>
                      <dt>Done by</dt>
                      <dd class="plan-by">
                        <Chip agentId="you" short="You" flat />
                        you
                        <Show when={block().at}>, {ago(block().at!)}</Show>
                      </dd>
                    </Show>
                    <Show when={block().state !== 'built' && block().files.length > 0}>
                      <dt>In the code</dt>
                      <dd class="plan-files">{fileLinks(block())}</dd>
                    </Show>
                  </dl>
                </Show>
                <Show
                  when={
                    inFlow(block().kind) &&
                    block().state !== 'built' &&
                    block().state !== 'before' &&
                    block().state !== 'done' &&
                    block().state !== 'yours'
                  }
                >
                  <p class="plan-given fine">
                    Built by{' '}
                    <Chip agentId={block().agent ?? taskAgent()} short={shortOf(block().agent ?? taskAgent())} flat />{' '}
                    {nameOf(block().agent ?? taskAgent(), agentName())}
                    {block().agent && block().agent !== taskAgent() ? ': the task is handed to it for this block' : ''}
                  </p>
                </Show>

                <Show when={engineering() && block().kind !== 'note'}>
                  <MatchCard
                    block={block()}
                    number={numbers().get(block().id)}
                    found={found(block().id)}
                    files={matched[taskId]?.files ?? []}
                    act={act}
                    save={saveCode(block())}
                    open={showInEditor}
                  />
                </Show>

                <div class="plan-actions">
                  <Switch>
                    <Match when={block().state === 'proposed'}>
                      <button
                        type="button"
                        class="btn primary"
                        onClick={() => void act(() => acceptBlock(taskId, block().id))}
                      >
                        Add it to the plan
                      </button>
                      <button
                        type="button"
                        class="btn"
                        onClick={() => void act(() => declineBlock(taskId, block().id))}
                      >
                        Not needed
                      </button>
                    </Match>
                    <Match when={!inFlow(block().kind)}>
                      <Show when={!engineering() && block().kind !== 'note'}>
                        <button type="button" class="btn" onClick={() => openMatch([block().id])}>
                          Match with the code
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="btn ghost"
                        onClick={() => void act(() => removeBlock(taskId, block().id))}
                      >
                        Remove
                      </button>
                    </Match>
                    <Match when={block().state === 'building'}>
                      <span class="fine">
                        {block().byName ?? agentName()} is building this block. Stop its turn to change the block.
                      </span>
                    </Match>
                    <Match when={block().state === 'done'}>
                      <button
                        type="button"
                        class="btn"
                        onClick={() => void act(() => markDone(taskId, [block().id], false))}
                      >
                        Not done by me
                      </button>
                      <Show when={!engineering()}>
                        <button type="button" class="btn" onClick={() => openMatch([block().id])}>
                          Match with the code
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="btn ghost"
                        onClick={() => void act(() => removeBlock(taskId, block().id))}
                      >
                        Remove
                      </button>
                    </Match>
                    <Match when={true}>
                      <Show when={block().state !== 'yours'}>
                        <button
                          type="button"
                          class="btn"
                          disabled={cannotSend()}
                          title={whyNot()}
                          onClick={() => void send(() => buildBlock(taskId, block().id))}
                        >
                          {block().state === 'built' ? 'Build it again' : 'Build this block'}
                        </button>
                      </Show>
                      <Show when={block().state !== 'before'}>
                        <button
                          type="button"
                          class="btn"
                          aria-haspopup="menu"
                          disabled={builders().length === 0}
                          onClick={(event) => giveMenu(event, [block().id])}
                        >
                          Give it to…
                        </button>
                      </Show>
                      <Show when={block().state === 'planned' || block().state === 'yours'}>
                        <button
                          type="button"
                          class="btn"
                          onClick={() => void act(() => markDone(taskId, [block().id], true))}
                        >
                          Done by me
                        </button>
                      </Show>
                      <Show when={!engineering()}>
                        <button type="button" class="btn" onClick={() => openMatch([block().id])}>
                          Match with the code
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="btn ghost"
                        onClick={() => void act(() => takeBlock(taskId, block().id, block().state !== 'yours'))}
                      >
                        {block().state === 'yours' ? 'Give it back to the agent' : 'I will do it myself'}
                      </button>
                      <button
                        type="button"
                        class="btn ghost"
                        onClick={() => void act(() => removeBlock(taskId, block().id))}
                      >
                        Remove
                      </button>
                    </Match>
                  </Switch>
                </div>
                <Show when={inFlow(block().kind)}>
                  <span class="fine">
                    <Switch>
                      <Match when={block().state === 'proposed'}>
                        It is not in the plan, so {agentName()} will not build it until you say yes.
                      </Match>
                      <Match when={block().state === 'yours'}>
                        This block is yours. {agentName()} leaves it alone and builds what comes after it.
                      </Match>
                      <Match when={block().state === 'done'}>
                        You built this block yourself. What comes after it can be built.
                      </Match>
                      <Match when={true}>
                        Change the text of a built block and it goes back to Planned. When it is built again,{' '}
                        {agentName()} is told how it read before.
                      </Match>
                    </Switch>
                  </span>
                </Show>
              </section>
            )}
          </Match>
        </Switch>
      </div>

      <Show when={join()}>
        {(line) => (
          <svg class="plan-join" aria-hidden="true">
            <line x1={line().x1} y1={line().y1} x2={line().x2} y2={line().y2} />
          </svg>
        )}
      </Show>
      <Show when={lasso()}>
        {(rect) => (
          <div
            class="plan-lasso"
            aria-hidden="true"
            style={{
              left: `${Math.min(rect().x1, rect().x2)}px`,
              top: `${Math.min(rect().y1, rect().y2)}px`,
              width: `${Math.abs(rect().x2 - rect().x1)}px`,
              height: `${Math.abs(rect().y2 - rect().y1)}px`,
            }}
          />
        )}
      </Show>
      <Show when={tip() && byId().get(tip()!.id)}>
        <BlockTip
          id={tipId}
          block={byId().get(tip()!.id)!}
          number={numbers().get(tip()!.id)}
          at={tip()!.at}
          taskAgent={taskAgent()}
        />
      </Show>

      <div class="statusline">
        <span>
          Point at a block for who built it and where. Shift-click picks more. Drag from the dot on a block to connect
          it, double-click to rename.
        </span>
        <span class="grow" />
        <Show when={plan()}>{(known) => <span class="plan-counts">{countsLine(known().counts)}</span>}</Show>
      </div>
    </section>
  );
}

/**
 * The card in the conversation for blocks the agent proposed while it was
 * building: each one waits there for "Add it to the plan" or "Not needed".
 */
export function PlanProposals(props: { task: Task }): JSX.Element {
  const taskId = () => props.task.info.id;
  const agentName = () => agentOf(props.task)?.name ?? 'The agent';
  const proposed = () =>
    (planOf(taskId())?.blocks ?? []).filter((block) => block.state === 'proposed' && block.from === 'build');
  const [problem, setProblem] = createSignal<string | null>(null);
  const answer = (work: Promise<unknown>) => {
    setProblem(null);
    work.catch((error) => setProblem(message(error)));
  };
  /** A name reads as a sentence; a name that was cut short gives way to the whole sentence. */
  const said = (block: Block) =>
    block.details && block.text.endsWith('…')
      ? block.details
      : /[.?!]$/.test(block.text)
        ? block.text
        : `${block.text}.`;

  return (
    <Show when={proposed().length > 0}>
      <section class="card pinned needs plan-proposals" aria-label="Blocks the agent wants to add to the plan">
        <h2>
          {proposed()[0].byName ?? agentName()} wants to add{' '}
          {proposed().length === 1 ? 'one block' : plural(proposed().length, 'block')}
        </h2>
        <For each={proposed()}>
          {(block) => (
            <div class="plan-proposal">
              <p>“{said(block)}”</p>
              <div class="actions">
                <button
                  type="button"
                  class="btn tall primary"
                  aria-label={`Add it to the plan: ${block.text}`}
                  onClick={() => answer(acceptBlock(taskId(), block.id))}
                >
                  Add it to the plan
                </button>
                <button
                  type="button"
                  class="btn tall"
                  aria-label={`Not needed: ${block.text}`}
                  onClick={() => answer(declineBlock(taskId(), block.id))}
                >
                  Not needed
                </button>
              </div>
            </div>
          )}
        </For>
        <Show when={problem()}>
          <p class="notice danger" role="alert">
            {problem()}
          </p>
        </Show>
        <span class="fine">
          {proposed().length === 1 ? 'It is' : 'They are'} not in the plan, so {agentName()} will not build{' '}
          {proposed().length === 1 ? 'it' : 'them'} until you say yes.
        </span>
      </section>
    </Show>
  );
}
