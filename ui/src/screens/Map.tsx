import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { go, taskHref } from '../app/router';
import { ago } from '../components/bits';
import {
  AskSplit,
  Badge,
  countsOf,
  FlowByFile,
  folderOf,
  GraphPicture,
  keptOf,
  Marks,
  PickPanel,
  plural,
  type FlowStep,
  type MapCtx,
  type MapPick,
  type PlaceMenu,
  type Tab,
} from '../components/MapParts';
import { chatAgents, showChat } from '../core/chats';
import { core } from '../core/client';
import { asksFlowOf, flowRequest, mainPath, parseFlow, type Flow } from '../core/flow';
import { recallCopy, rememberCopy } from '../core/kept';
import {
  addChat,
  agentOf,
  getMap,
  getMapSteps,
  sendPrompt,
  setChatWrites,
  state as store,
  type CodeMap,
  type MapCenter,
  type MapDef,
  type MapFailing,
  type MapFile,
  type MapStepFacts,
  type Task,
} from '../core/store';
import { openInEditor, saveAll } from '../core/work';
import { fileItems } from '../menus/conversation';
import { showMenu } from '../menus/show';

// The frame of a picture and its lines are the Plan view's too.
export { Lines, Stage } from '../components/MapParts';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const baseName = (path: string) => path.split('/').pop() ?? path;

/** How many definitions a file shows before "and N more". */
const DEFS_SHOWN = 8;
/** How tall a picture may get before it is dragged up and down. */
const TALLEST = 560;

const TABS: { id: Tab; name: string }[] = [
  { id: 'modules', name: 'Modules' },
  { id: 'flow', name: 'Flow' },
  { id: 'deps', name: 'Dependencies' },
  { id: 'calls', name: 'Calls' },
];

type Picked = { path: string; symbol: string | null };

/** The centre and the tab the user picked for each task, so a look at the code and back does not lose them. */
const [picked, setPicked] = createStore<Record<string, Picked | undefined>>({});
const [tabs, setTabs] = createStore<Record<string, Tab | undefined>>({});

/** The centre is also remembered between visits, like the open files of a task. */
function rememberedCenter(taskId: string): Picked | undefined {
  try {
    const kept = JSON.parse(localStorage.getItem(`ae.map.${taskId}`) ?? 'null') as Partial<Picked> | null;
    if (kept && typeof kept.path === 'string') return { path: kept.path, symbol: kept.symbol ?? null };
  } catch {
    // Storage may be refused or hold something else; the map then starts where the core suggests.
  }
  return undefined;
}

function rememberCenter(taskId: string, center: Picked) {
  setPicked(taskId, center);
  try {
    localStorage.setItem(`ae.map.${taskId}`, JSON.stringify(center));
  } catch {
    // The centre still holds for this visit.
  }
}

/** Whether files the task did not change are shown around the ones it did. One setting for every task. */
function rememberedUnchanged(): boolean {
  try {
    return localStorage.getItem('ae.map.unchanged') !== 'no';
  } catch {
    return true;
  }
}

/** "`loginLimiter` in `src/a.ts`", the way a message names the centre. */
const named = (at: MapCenter) => (at.symbol ? `\`${at.symbol}\` in \`${at.path}\`` : `\`${at.path}\``);

/** One file of Modules: its name and marks, then what it defines, then the tests that fail in it. */
function FileRow(props: { ctx: MapCtx; file: MapFile }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const shown = createMemo<MapDef[]>(() => {
    const defs = props.file.defs;
    if (all() || defs.length <= DEFS_SHOWN) return defs;
    // Room for a few: what the task changed first, then the rest, each in the order of the file.
    const keep = new Set([...defs.filter((def) => def.changed), ...defs].slice(0, DEFS_SHOWN));
    return defs.filter((def) => keep.has(def));
  });
  const more = () => props.file.defs.length - shown().length;
  const name = () => baseName(props.file.path);
  const failing = () => props.file.failing.map((index) => props.ctx.map().failing[index]).filter(Boolean);
  const covering = () => props.file.covering.map((index) => props.ctx.map().failing[index]).filter(Boolean);
  const isPicked = (pick: MapPick | null, def?: string) =>
    def
      ? pick?.kind === 'def' && pick.path === props.file.path && pick.name === def
      : pick?.kind === 'file' && pick.path === props.file.path;
  const marks = (item: { changed: boolean; yours: boolean; failing: number[] }, isNew: boolean) => {
    const words: string[] = [];
    if (item.changed) words.push(isNew ? 'new in this task' : 'changed in this task');
    if (item.failing.length > 0) {
      words.push(item.failing.length === 1 ? 'a test fails here' : `${item.failing.length} tests fail here`);
    }
    if (item.yours) words.push('changed by you, not committed');
    return words.length > 0 ? `, ${words.join(', ')}` : '';
  };
  const steps = (numbers: number[]) => (numbers.length > 0 ? `, step ${numbers.join(' and ')} of the path` : '');
  /** What fails, in words: the tests of this file, those whose runner names a line of it, and those of a file that imports it. */
  const fails = () => {
    const parts: string[] = [];
    const names = (list: MapFailing[]) => list.map((test) => test.test).join(', ');
    if (props.file.tests > 0) {
      const own = failing();
      parts.push(
        own.length > 0
          ? `${plural(props.file.tests, 'test')} · ${own.length} ${own.length === 1 ? 'fails' : 'fail'}: ${names(own)}`
          : plural(props.file.tests, 'test'),
      );
    } else if (failing().length > 0) {
      parts.push(
        `${failing().length === 1 ? 'A test fails' : `${failing().length} tests fail`} here: ${names(failing())}`,
      );
    }
    if (covering().length > 0) {
      parts.push(
        `${covering().length === 1 ? 'A test that imports it fails' : `${covering().length} tests that import it fail`}: ${names(covering())}`,
      );
    }
    return parts;
  };
  return (
    <li
      class="map-file-row"
      classList={{
        failing: props.file.failing.length > 0,
        grey: !props.file.changed,
        picked: isPicked(props.ctx.picked()),
      }}
      // On a file or on one of the things it defines.
      onContextMenu={(event) => {
        const def = (event.target as Element).closest<HTMLElement>('[data-line]');
        props.ctx.menu(event, props.file.path, def ? Number(def.dataset.line) : undefined);
      }}
    >
      <span class="map-file-mark" aria-hidden="true">
        <Show
          when={props.file.failing.length > 0}
          fallback={
            <Show when={props.file.changed}>
              <span class="map-dot" />
            </Show>
          }
        >
          <span class="map-fail-sign">!</span>
        </Show>
      </span>
      <div class="map-file-body">
        <div class="map-file-head">
          <button
            type="button"
            class="map-file"
            classList={{ changed: props.file.changed }}
            title={props.file.path}
            aria-pressed={isPicked(props.ctx.picked())}
            aria-label={`${name()}${marks(props.file, props.file.new)}${steps(props.ctx.numbers(props.file.path, null))}`}
            onClick={() => props.ctx.pick({ kind: 'file', path: props.file.path })}
          >
            {name()}
          </button>
          <For each={props.ctx.numbers(props.file.path, null)}>{(number) => <Badge number={number} />}</For>
          <span class="map-file-tags">
            <Show when={props.file.changed && countsOf(props.file)}>
              <span class="map-tag">{countsOf(props.file)}</span>
            </Show>
            <Show when={props.file.yours}>
              <span class="map-tag yours">
                <span class="map-ring" aria-hidden="true" />
                yours, not committed
              </span>
            </Show>
          </span>
        </div>
        <Show when={props.file.defs.length > 0}>
          <div class="map-defs">
            <For each={shown()}>
              {(def) => (
                <button
                  type="button"
                  class="map-def"
                  classList={{ changed: def.changed, failing: def.failing.length > 0 }}
                  data-line={def.line}
                  title={`${props.file.path}, line ${def.line}`}
                  aria-pressed={isPicked(props.ctx.picked(), def.name)}
                  aria-label={`${def.kind} ${def.name}${marks(def, props.file.new)}${steps(props.ctx.numbers(props.file.path, def.name))}`}
                  onClick={() => props.ctx.pick({ kind: 'def', path: props.file.path, name: def.name })}
                >
                  <For each={props.ctx.numbers(props.file.path, def.name)}>
                    {(number) => <Badge number={number} failing={def.failing.length > 0} />}
                  </For>
                  <i>{def.kind}</i> {def.name}
                </button>
              )}
            </For>
            <Show when={more() > 0}>
              <button type="button" class="map-def more" onClick={() => setAll(true)}>
                and {more()} more
              </button>
            </Show>
          </div>
        </Show>
        <For each={fails()}>
          {(line, index) => (
            <p
              class="map-file-fails"
              classList={{ quiet: index() === 0 && props.file.tests > 0 && failing().length === 0 }}
            >
              {line}
            </p>
          )}
        </For>
      </div>
    </li>
  );
}

/** Modules: each folder a box with its files, what they define, and the marks of each. Packages in a box of their own. */
function Modules(props: { ctx: MapCtx }): JSX.Element {
  const folders = createMemo(() => {
    const all = props.ctx.map().tree;
    const groups = new Map<string, MapFile[]>();
    for (const file of all) {
      const folder = folderOf(file.path);
      groups.set(folder, [...(groups.get(folder) ?? []), file]);
    }
    return [...groups.entries()]
      .map(([folder, files]) => ({
        folder,
        files,
        // What the task changed first, then what stands around it.
        shown: [...files.filter((file) => file.changed), ...files.filter((file) => !file.changed)].filter(
          (file) => props.ctx.showUnchanged() || file.changed,
        ),
        changed: files.filter((file) => file.changed).length,
      }))
      .filter((group) => group.shown.length > 0);
  });
  const unread = () => props.ctx.map().tree.some((file) => file.language === null);
  const usedBy = (users: string[]) => users.map(baseName).join(', ');
  return (
    <div class="map-modules">
      <div class="map-mods">
        <For each={folders()}>
          {(group) => (
            <section class="map-mod" aria-label={`Folder ${group.folder || './'}`}>
              <div class="map-mod-head">
                <h3 class="map-folder-name">{group.folder || './'}</h3>
                <span class="fine">
                  {group.changed === 0
                    ? 'not changed'
                    : group.changed === group.files.length
                      ? `${plural(group.changed, 'file')} changed`
                      : `${group.changed} of ${plural(group.files.length, 'file')} changed`}
                </span>
              </div>
              <ul class="map-mod-files">
                <For each={group.shown}>{(file) => <FileRow ctx={props.ctx} file={file} />}</For>
              </ul>
            </section>
          )}
        </For>
        <Show when={props.ctx.map().packages.length > 0}>
          <section class="map-mod other" aria-label="Packages">
            <div class="map-mod-head">
              <h3 class="map-folder-name">Packages</h3>
              <span class="fine">outside the project</span>
            </div>
            <ul class="map-mod-files">
              <For each={props.ctx.map().packages}>
                {(found) => (
                  <li class="map-file-row package">
                    <span class="map-file-mark" />
                    <div class="map-file-body">
                      <button
                        type="button"
                        class="map-file"
                        aria-pressed={(() => {
                          const now = props.ctx.picked();
                          return now?.kind === 'package' && now.name === found.name;
                        })()}
                        aria-label={`${found.name}, a package`}
                        onClick={() => props.ctx.pick({ kind: 'package', name: found.name })}
                        onContextMenu={(event) => props.ctx.menu(event, found.via.path, found.via.line)}
                      >
                        {found.name}
                      </button>
                      <p class="map-pkg-use">
                        <Show when={found.names.length > 0}>
                          <span class="mono">{found.names.join(', ')}</span>
                          {' · '}
                        </Show>
                        used by {usedBy(found.users)}
                      </p>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </div>
      <Show when={unread()}>
        <span class="fine">A file with nothing under its name is of a kind the map does not read yet.</span>
      </Show>
      <For each={props.ctx.map().notes}>{(note) => <span class="fine">{note}</span>}</For>
    </div>
  );
}

/**
 * The Map view: pictures of the code this task changed, in four tabs. Modules, Dependencies and
 * Calls are worked out by the core from the files; the flow takes understanding the code, so the
 * task's agent is asked to draw it. What the core knows beside the change marks every box: what
 * the task changed, the tests that fail in the task's checks, what the user wrote and has not
 * committed, and the stops on the path of the flow. A picked box is described in a panel with
 * buttons that act on it.
 */
export function MapView(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  const agentName = () => agentOf(props.task)?.name ?? 'the agent';
  const canSend = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';

  // The map as it was drawn last time is there at once; it is read anew behind that.
  const kept = `task:${taskId}:map`;
  const [state, setState] = createStore<{ map: CodeMap | null }>({ map: recallCopy<CodeMap>(kept) });
  const [problem, setProblem] = createSignal<string | null>(null);
  const [sendProblem, setSendProblem] = createSignal<string | null>(null);
  const [sending, setSending] = createSignal(false);
  const [pick, setPick] = createSignal<MapPick | null>(null);
  const [unchanged, setUnchanged] = createSignal(rememberedUnchanged());
  /** Read anew each time the map is: the steps' facts follow it. */
  const [version, setVersion] = createSignal(0);
  const tab = () => tabs[taskId] ?? 'modules';
  const showTab = (next: Tab) => {
    setTabs(taskId, next);
    setPick(null);
  };

  let asked = 0;
  const load = async () => {
    const mine = ++asked;
    try {
      const next = await getMap(taskId, picked[taskId]);
      if (mine !== asked) return;
      // Boxes that are the same as before stay as they are, so the keyboard keeps its place.
      setState('map', reconcile(rememberCopy(kept, next)));
      setProblem(null);
      setVersion((count) => count + 1);
    } catch (error) {
      if (mine !== asked) return;
      setProblem(message(error));
    }
  };

  // Several events often arrive together; one read a moment later covers them all.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 150);
  };
  onMount(() => {
    if (!picked[taskId]) {
      const kept = rememberedCenter(taskId);
      if (kept) setPicked(taskId, kept);
    }
    // What the user typed in the code is saved first, so the map shows what they see.
    void saveAll(taskId).then(load);
    const stop = core.onEvent((event) => {
      const mine = event.data?.taskId === taskId;
      if (
        (event.event === 'git.changed' || event.event === 'review.changed' || event.event === 'checks.changed') &&
        mine
      ) {
        soon();
      }
      if (event.event === 'link.open') soon();
    });
    // Coming back to the window: another program may have changed the files meanwhile.
    window.addEventListener('focus', soon);
    onCleanup(() => {
      clearTimeout(timer);
      stop();
      window.removeEventListener('focus', soon);
    });
  });

  const center = () => state.map?.center ?? null;
  const pickCenter = (index: number) => {
    const next = state.map?.centers[index];
    if (!next) return;
    rememberCenter(taskId, { path: next.path, symbol: next.symbol });
    void load();
  };
  /** Moves the centre to a file or a definition, and shows it in a tab with it picked. */
  const centerOn = (path: string, symbol: string | null, toTab?: Tab) => {
    rememberCenter(taskId, { path, symbol });
    if (toTab) showTab(toTab);
    if (toTab === 'calls')
      setPick({ kind: 'node', graph: 'calls', id: symbol ? `def:${path}#${symbol}` : `file:${path}` });
    if (toTab === 'deps') setPick({ kind: 'node', graph: 'deps', id: `file:${path}` });
    void load();
  };

  const showInEditor = (path: string, line?: number) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line), 0);
  };
  const placeMenu: PlaceMenu = (event, path, line) =>
    showMenu(event, fileItems({ path, line }, props.task.info.cwd, { open: showInEditor }), path);

  const send = async (text: string) => {
    if (!canSend() || sending()) return;
    setSending(true);
    setSendProblem(null);
    try {
      // What was typed in the code is saved first, so the agent works on what the user sees.
      await saveAll(taskId);
      await sendPrompt(taskId, text);
    } catch (error) {
      setSendProblem(message(error));
    } finally {
      setSending(false);
    }
  };
  /** The other agents a question can go to: each in a new chat of this task. */
  const others = () => chatAgents(store.agents).filter((agent) => agent.id !== props.task.info.agentId);
  const sendOther = async (agentId: string, text: string, writes: boolean) => {
    if (sending()) return;
    setSending(true);
    setSendProblem(null);
    try {
      await saveAll(taskId);
      const chatId = await addChat(taskId, agentId);
      if (writes) await setChatWrites(chatId, true);
      showChat(taskId, chatId);
      await sendPrompt(taskId, text, [], [], chatId);
    } catch (error) {
      setSendProblem(message(error));
    } finally {
      setSending(false);
    }
  };
  const askFlow = () => {
    const at = center();
    if (at) void send(flowRequest(at));
  };

  /**
   * Where the flow of the centre stands: never asked for, asked and not yet
   * answered, drawn, or answered in a way that cannot be drawn. It is read
   * from the conversation, so it is still there after a reload.
   */
  const flow = createMemo<
    | { kind: 'none' }
    | { kind: 'waiting' }
    | { kind: 'drawn'; flow: Flow; at: number }
    | { kind: 'bad'; problem: string }
  >(() => {
    const at = center();
    const feed = props.task.feed;
    if (!at) return { kind: 'none' };
    const request = feed.findLastIndex((entry) => entry.kind === 'user' && asksFlowOf(entry.text, at));
    if (request < 0) return { kind: 'none' };
    // Everything the agent said from the request up to the user's next message is its answer.
    let answer = '';
    let answeredAt = 0;
    let over = false;
    for (const entry of feed.slice(request + 1)) {
      if (entry.kind === 'user') {
        over = true;
        break;
      }
      if (entry.kind === 'agent') {
        answer += `${entry.text}\n`;
        answeredAt = entry.at;
      }
    }
    const read = parseFlow(answer);
    if (read.ok) return { kind: 'drawn', flow: read.flow, at: answeredAt };
    // While the agent is still at it, a half-written block is not a wrong one.
    if (!over && !canSend()) return { kind: 'waiting' };
    return { kind: 'bad', problem: read.problem };
  });
  const drawn = createMemo(() => {
    const now = flow();
    return now.kind === 'drawn' ? now : null;
  });
  const wrong = createMemo(() => {
    const now = flow();
    return now.kind === 'bad' ? now.problem : null;
  });

  // What the core knows of the places the steps name, read for each drawing and each new reading of the map.
  const [facts, setFacts] = createSignal<{
    of: Flow;
    steps: Record<string, MapStepFacts>;
    failing: MapFailing[];
  } | null>(null);
  createEffect(
    on([drawn, version], ([now]) => {
      if (!now) return;
      const placed = now.flow.nodes.filter((node) => node.path && node.line !== null);
      if (placed.length === 0) {
        setFacts({ of: now.flow, steps: {}, failing: [] });
        return;
      }
      getMapSteps(
        taskId,
        placed.map((node) => ({ path: node.path!, line: node.line! })),
        now.at,
      )
        .then((answer) => {
          if (drawn()?.flow !== now.flow) return;
          const steps: Record<string, MapStepFacts> = {};
          placed.forEach((node, index) => {
            if (answer.steps[index]) steps[node.id] = answer.steps[index];
          });
          setFacts({ of: now.flow, steps, failing: answer.failing });
        })
        .catch(() => setFacts(null));
    }),
  );
  const steps = createMemo<FlowStep[]>(() => {
    const now = drawn();
    if (!now) return [];
    const known = facts()?.of === now.flow ? facts()!.steps : {};
    const numbers = new Map(mainPath(now.flow).map((id, index) => [id, index + 1]));
    return now.flow.nodes.map((node) => ({
      node,
      facts: known[node.id] ?? null,
      number: numbers.get(node.id) ?? null,
    }));
  });
  /** The numbers of the main path at a place: a definition (by name), outside every definition (null), or the whole file. */
  const numbers = (path: string, def?: string | null) =>
    steps()
      .filter((step) => step.number !== null && step.facts?.here && step.facts.path === path)
      .filter((step) => def === undefined || (step.facts!.def?.name ?? null) === def)
      .map((step) => step.number!);
  /** What the path is called: after what the flow was drawn of. */
  const pathName = () => (drawn() ? (center()?.label ?? null) : null);

  const ctx: MapCtx = {
    map: () => state.map!,
    center,
    picked: pick,
    pick: setPick,
    numbers,
    open: showInEditor,
    menu: placeMenu,
    centerOn,
    showChecks: () => go(taskHref(taskId, 'checks')),
    agentName,
    canSend,
    sending,
    send: (text) => void send(text),
    others,
    sendOther: (agentId, text, writes) => void sendOther(agentId, text, writes),
    showUnchanged: unchanged,
    steps,
    stepFailing: () => facts()?.failing ?? [],
    arrows: () => drawn()?.flow.arrows ?? [],
  };

  // ----- the head line of each tab -----

  /** How many tests fail in the boxes of a picture: each test once. */
  const failingIn = (nodes: { failing: number[]; covering: number[] }[]) =>
    new Set(nodes.flatMap((node) => [...node.failing, ...node.covering])).size;
  const head = createMemo<{ main: string; fail: string | null; yours: string | null; sub: string }>(() => {
    const map = state.map;
    const at = center();
    if (!map) return { main: '', fail: null, yours: null, sub: '' };
    const now = tab();
    if (now === 'modules') {
      const changed = map.tree.filter((file) => file.changed);
      const folders = new Set(changed.map((file) => folderOf(file.path))).size;
      const yours = map.tree.filter((file) => file.yours).length;
      return {
        main: `${plural(changed.length, 'file')} changed in ${plural(folders, 'folder')}`,
        fail:
          map.failing.length > 0
            ? `${plural(map.failing.length, 'test')} ${map.failing.length === 1 ? 'fails' : 'fail'}`
            : null,
        yours: yours > 0 ? `${plural(yours, 'file')} with changes of yours not committed` : null,
        sub: pathName()
          ? `The numbers follow ${pathName()}, as ${agentName()} drew its flow.`
          : 'Pick a file or a definition to see what it is and what to do with it.',
      };
    }
    if (!at)
      return {
        main: 'Nothing to draw around',
        fail: null,
        yours: null,
        sub: 'This task has not changed a file the map can read.',
      };
    if (now === 'flow') {
      const done = drawn();
      if (!done) {
        return {
          main: `The flow of ${at.label}`,
          fail: null,
          yours: null,
          sub: `A flow takes understanding the code, so ${agentName()} draws it.`,
        };
      }
      const list = steps();
      const files = new Set(list.filter((step) => step.facts?.here).map((step) => step.facts!.path));
      const projects = [...new Set(list.map((step) => step.facts?.project).filter((name): name is string => !!name))];
      const failingAt = list.filter((step) => (step.facts?.failing.length ?? 0) > 0);
      const numbered = failingAt.filter((step) => step.number !== null).map((step) => step.number!);
      const since = [...new Set(list.filter((step) => step.facts?.since).map((step) => baseName(step.facts!.path)))];
      const where = [plural(files.size, 'file'), ...projects.map((name) => name)].join(' and ');
      return {
        main: `${at.label} goes through ${plural(list.length, 'step')}${files.size + projects.length > 0 ? ` in ${where}` : ''}`,
        fail:
          failingAt.length === 0
            ? null
            : numbered.length > 0
              ? `tests fail at ${numbered.length === 1 ? 'step' : 'steps'} ${numbered.join(' and ')}`
              : 'tests fail at a step off the main path',
        yours: null,
        sub: `${agentName()} drew this flow from the code ${ago(done.at)}.${
          since.length > 0 ? ` ${since.join(', ')} changed since then.` : ''
        }`,
      };
    }
    if (now === 'deps') {
      const nodes = keptOf(map.deps, unchanged()).nodes;
      const before = nodes.filter((node) => node.layer < 0).length;
      const files = nodes.filter((node) => node.layer === 1 && node.kind === 'file').length;
      const packages = nodes.filter((node) => node.layer === 1 && node.kind === 'package').length;
      const name = baseName(at.path);
      const needs = [files > 0 ? plural(files, 'file') : '', packages > 0 ? plural(packages, 'package') : '']
        .filter(Boolean)
        .join(' and ');
      const fails = failingIn(nodes);
      return {
        main: `${before > 0 ? `${plural(before, 'file')} ${before === 1 ? 'needs' : 'need'} ${name}` : `No file the map can see needs ${name}`}; ${needs ? `it needs ${needs}` : 'it needs nothing the map can see'}`,
        fail: fails > 0 ? `${plural(fails, 'test')} ${fails === 1 ? 'fails' : 'fail'} in these files` : null,
        yours: null,
        sub: `Arrows point from a file to what it needs: one step to the left of ${name}, two to the right.`,
      };
    }
    const nodes = keptOf(map.calls, unchanged()).nodes;
    const callers = nodes.filter((node) => node.layer < 0).length;
    const callees = nodes.filter((node) => node.layer === 1).length;
    const fails = failingIn(nodes);
    return {
      main: `${callers > 0 ? `${plural(callers, 'place')} ${callers === 1 ? 'calls' : 'call'} ${at.label}` : `Nothing the map can see calls ${at.label}`}, and it calls ${callees}`,
      fail: fails > 0 ? `${plural(fails, 'test')} ${fails === 1 ? 'fails' : 'fail'} in these places` : null,
      yours: null,
      sub: 'Arrows point from a caller to what it calls: one step to the left, two to the right.',
    };
  });

  /** What "Ask agent to explain …" asks, in the tab's own words. */
  const explain = createMemo<{ what: string; text: string } | null>(() => {
    const at = center();
    const map = state.map;
    if (!map) return null;
    if (tab() === 'modules') {
      const changed = map.tree.filter((file) => file.changed).slice(0, 30);
      if (changed.length === 0) return null;
      return {
        what: 'explain these changes',
        text: `Map, the modules of this task\n\nExplain what changed in these files and how they fit together:\n${changed
          .map((file) => `- \`${file.path}\``)
          .join('\n')}`,
      };
    }
    if (!at) return null;
    if (tab() === 'flow') {
      if (!drawn()) return null;
      return {
        what: 'explain this flow',
        text: `Map, the flow of ${named(at)}\n\nExplain this flow: what happens at each step, and what this task changed in it.`,
      };
    }
    if (tab() === 'deps') {
      return {
        what: 'explain these links',
        text: `Map, the dependencies of \`${at.path}\`\n\nExplain these links: why the files that import \`${at.path}\` need it, and what it needs.`,
      };
    }
    return {
      what: 'explain these calls',
      text: `Map, the calls around ${named(at)}\n\nExplain these calls: who calls it, what it calls, and what this task changed in them.`,
    };
  });

  // A message that could not be sent was about the old centre.
  createEffect(on(center, () => setSendProblem(null), { defer: true }));

  /** The tab bar: one stop for the keyboard, the arrows move between tabs. */
  const tabKeys = (event: KeyboardEvent) => {
    const index = TABS.findIndex((one) => one.id === tab());
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = TABS[(index + step + TABS.length) % TABS.length];
    showTab(next.id);
    document.getElementById(`map-tab-${taskId}-${next.id}`)?.focus();
  };

  /** The path of the flow at the foot of a picture: each stop numbered, as the flow runs. */
  const PathStrip = () => (
    <Show when={drawn() && pathName()}>
      <nav class="map-path" aria-label={`Path of ${pathName()}`}>
        <h3 class="map-kicker">Path of {pathName()}</h3>
        <ol>
          <For each={mainPath(drawn()!.flow)}>
            {(id, index) => {
              const step = () => steps().find((one) => one.node.id === id);
              const arrow = () => {
                const ids = mainPath(drawn()!.flow);
                return drawn()!.flow.arrows.find((one) => one.from === id && one.to === ids[index() + 1]);
              };
              const fails = () => (step()?.facts?.failing.length ?? 0) > 0;
              return (
                <li>
                  <button
                    type="button"
                    class="map-path-stop"
                    classList={{ failing: fails() }}
                    onClick={() => {
                      showTab('flow');
                      setPick({ kind: 'step', id });
                    }}
                  >
                    <Badge number={index() + 1} failing={fails()} />
                    <Show when={step()?.facts?.def} fallback={<span>{step()?.node.text}</span>}>
                      {(def) => <span class="mono">{def().name}</span>}
                    </Show>
                    <Show when={fails()}>
                      <span class="map-path-fail"> · test fails</span>
                    </Show>
                  </button>
                  <Show when={arrow()}>
                    <span class="map-path-arrow" aria-hidden="true">
                      {arrow()!.label ? ` → ${arrow()!.label} →` : ' →'}
                    </span>
                  </Show>
                </li>
              );
            }}
          </For>
        </ol>
      </nav>
    </Show>
  );

  return (
    <section class="center map" aria-label="Map of this task">
      <Show
        when={state.map}
        fallback={
          <div class="center-note">
            <h2>{problem() ? 'The map cannot be drawn' : 'Reading the code'}</h2>
            <p>{problem()}</p>
          </div>
        }
      >
        {(map) => (
          <Show
            when={map().tree.length > 0}
            fallback={
              <div class="center-note">
                <h2>Nothing to map yet</h2>
                <p>The map shows the files this task changed and the code around them.</p>
                <p>
                  {props.task.info.branch
                    ? `When ${agentName()} or you change a file, it appears here.`
                    : 'This folder has no git, so the map only knows about files you save in the editor.'}
                </p>
              </div>
            }
          >
            <header class="map-top">
              <div class="map-title">
                <h2>
                  {head().main}
                  <Show when={head().fail}>
                    <span class="map-title-fail"> · {head().fail}</span>
                  </Show>
                  <Show when={head().yours}>
                    <span class="map-title-soft"> · {head().yours}</span>
                  </Show>
                </h2>
                <p class="fine">{head().sub}</p>
              </div>
              <div class="map-top-actions">
                <Show when={tab() === 'flow' && center() && flow().kind !== 'waiting'}>
                  <button
                    type="button"
                    class="btn small"
                    disabled={!canSend() || sending()}
                    title={canSend() ? undefined : `Wait until ${agentName()} has finished its turn`}
                    onClick={askFlow}
                  >
                    {flow().kind === 'none' ? 'Ask agent to draw the flow' : 'Ask agent to draw it again'}
                  </button>
                </Show>
                <Show when={explain()}>
                  {(asking) => <AskSplit ctx={ctx} what={asking().what} text={() => asking().text} primary />}
                </Show>
              </div>
            </header>

            <div class="map-bar">
              <Show when={center()}>
                {(at) => (
                  <label class="map-center">
                    <span class="soft" aria-hidden="true">
                      Centered on
                    </span>
                    <span class="mono" aria-hidden="true">
                      {at().symbol ? `${at().label} in ${baseName(at().path)}` : at().label}
                    </span>
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M4 6l4 4 4-4" />
                    </svg>
                    {/* A real list under the drawn button: the keyboard and screen readers get it for free. */}
                    <select
                      aria-label="Centered on"
                      title={`${at().path}${at().symbol ? `, line ${at().line}` : ''}`}
                      onChange={(event) => pickCenter(Number(event.currentTarget.value))}
                    >
                      <For each={map().centers}>
                        {(option, index) => (
                          <option value={index()} selected={option.path === at().path && option.symbol === at().symbol}>
                            {option.symbol
                              ? `${option.label} in ${baseName(option.path)}`
                              : `${option.path}, the whole file`}
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                )}
              </Show>
              <Show when={tab() !== 'flow'}>
                <label class="map-check">
                  <input
                    type="checkbox"
                    checked={unchanged()}
                    onChange={(event) => {
                      const on = event.currentTarget.checked;
                      setUnchanged(on);
                      try {
                        localStorage.setItem('ae.map.unchanged', on ? 'yes' : 'no');
                      } catch {
                        // The setting holds for this visit.
                      }
                    }}
                  />
                  Show files the task did not change
                </label>
              </Show>
              <span class="grow" />
              <div class="map-tabs" role="tablist" aria-label="Pictures of the map" onKeyDown={tabKeys}>
                <For each={TABS}>
                  {(one) => (
                    <button
                      type="button"
                      role="tab"
                      id={`map-tab-${taskId}-${one.id}`}
                      aria-selected={tab() === one.id}
                      aria-controls={`map-panel-${taskId}`}
                      tabIndex={tab() === one.id ? 0 : -1}
                      onClick={() => showTab(one.id)}
                    >
                      {one.name}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <Show when={sendProblem()}>
              <p class="banner danger" role="alert">
                <span class="grow">{sendProblem()}</span>
                <button type="button" class="btn tiny" onClick={() => setSendProblem(null)}>
                  Dismiss
                </button>
              </p>
            </Show>
            {/* The map on screen is from the last reading that worked; say so when a newer one failed. */}
            <Show when={problem()}>
              <p class="banner danger" role="alert">
                <span class="grow">The map could not be read again, so this one may be out of date. {problem()}</span>
                <button type="button" class="btn tiny" onClick={() => void load()}>
                  Read it again
                </button>
              </p>
            </Show>

            <div class="map-body">
              <div
                class="map-main"
                role="tabpanel"
                id={`map-panel-${taskId}`}
                aria-labelledby={`map-tab-${taskId}-${tab()}`}
                aria-label={TABS.find((one) => one.id === tab())!.name}
              >
                <Switch>
                  <Match when={tab() === 'modules'}>
                    <Modules ctx={ctx} />
                  </Match>
                  <Match when={!center()}>
                    <p class="map-note">
                      This task has not changed a file the map can read, so there is nothing to draw around.
                    </p>
                  </Match>
                  <Match when={tab() === 'flow'}>
                    <Switch>
                      <Match when={flow().kind === 'none'}>
                        <div class="map-empty">
                          <p class="map-note">
                            A flow takes understanding the code, so {agentName()} draws it. Asking sends it one message
                            about {center()!.label}. Each step that names a place in the code gets a column for its
                            file, with what fails there.
                          </p>
                        </div>
                      </Match>
                      <Match when={flow().kind === 'waiting'}>
                        <p class="map-note" role="status">
                          Waiting for {agentName()} to draw the flow of {center()!.label}.
                        </p>
                      </Match>
                      <Match when={drawn()}>
                        {(now) => (
                          <FlowByFile
                            ctx={ctx}
                            flow={now().flow}
                            label={`Flow of ${center()!.label}`}
                            tallest={TALLEST}
                          />
                        )}
                      </Match>
                      <Match when={wrong()}>
                        <p class="map-note" role="alert">
                          {agentName()} answered, but not in the flow format, so there is nothing to draw. {wrong()}
                        </p>
                      </Match>
                    </Switch>
                  </Match>
                  <Match when={tab() === 'deps'}>
                    <GraphPicture
                      ctx={ctx}
                      graph={keptOf(map().deps, unchanged())}
                      which="deps"
                      label={`Dependencies of ${baseName(center()!.path)}`}
                      tallest={TALLEST}
                    />
                    <Show when={map().deps.nodes.length === 1}>
                      <span class="fine">
                        {baseName(center()!.path)} imports nothing the map can see, and no file imports it.
                      </span>
                    </Show>
                    <Show when={map().deps.nodes.some((node) => node.layer < 0)}>
                      <span class="fine">
                        Only files that import {baseName(center()!.path)} itself stand on the left: the files that reach
                        it through another file are one step further.
                      </span>
                    </Show>
                    <LeftOut graph={keptOf(map().deps, unchanged())} />
                  </Match>
                  <Match when={tab() === 'calls'}>
                    <Show
                      when={map().calls.nodes.length > 0}
                      fallback={
                        <p class="map-note">
                          No function of {baseName(center()!.path)} was changed, so there are no calls to draw.
                        </p>
                      }
                    >
                      <GraphPicture
                        ctx={ctx}
                        graph={keptOf(map().calls, unchanged())}
                        which="calls"
                        label={`Calls around ${center()!.label}`}
                        tallest={TALLEST}
                      />
                      <Show when={map().calls.nodes.every((node) => node.layer === 0)}>
                        <span class="fine">Nothing the map can see uses it, and it calls nothing.</span>
                      </Show>
                      <span class="fine">
                        Tests, and code that runs when a file loads, count the whole file as the caller. Who calls a
                        caller is one step further: center the map on it to see.
                      </span>
                      <LeftOut graph={keptOf(map().calls, unchanged())} />
                    </Show>
                  </Match>
                </Switch>
              </div>
              <aside class="map-side" aria-label="What is picked, and the marks">
                <PickPanel ctx={ctx} pathName={pathName()} />
                <Marks path={pathName()} flow={tab() === 'flow'} />
              </aside>
            </div>
            <Show when={tab() !== 'flow'}>
              <PathStrip />
            </Show>
          </Show>
        )}
      </Show>
    </section>
  );
}

/** What stands under a picture that left boxes out: to keep it readable, or because the task did not change them. */
function LeftOut(props: { graph: { hidden: number; away: number } }): JSX.Element {
  return (
    <>
      <Show when={props.graph.hidden > 0}>
        <span class="fine">
          {plural(props.graph.hidden, 'more box', 'more boxes')} left out to keep the picture readable.
        </span>
      </Show>
      <Show when={props.graph.away > 0}>
        <span class="fine">
          {props.graph.away === 1
            ? '1 box of a file the task did not change is left out.'
            : `${props.graph.away} boxes of files the task did not change are left out.`}
        </span>
      </Show>
    </>
  );
}
