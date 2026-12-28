import { AgentCatalog } from '../components/AgentCatalog';
import { ToolServers } from '../components/ToolServers';
import { EditingSettings } from '../components/EditingSettings';
import {
  createEffect,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch as Which,
  type JSX,
} from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { recall, recallCopy, rememberCopy } from '../core/kept';
import { Chip, Icon, Switch } from '../components/bits';
import { route } from '../app/router';
import { core } from '../core/client';
import { askPermission, permission, refusal, type Permission } from '../core/notify';
import { choiceOf, LIMITS, readLimit, type LimitChoice } from '../core/load';
import { showOnboardingAgain } from '../core/onboarding';
import { chooseTheme, themeChoice, type ThemeChoice } from '../core/theme';
import {
  commandLine,
  envText,
  getSettings,
  joinArgs,
  NOTICE_KINDS,
  parseEnv,
  removeAgent,
  resetAgent,
  saveAgent,
  setSettings,
  shortFor,
  splitArgs,
  tryAgent,
  type AgentSetting,
  type NoticeKind,
  type Settings as SettingsState,
  type Tried,
} from '../core/settings';
import { state } from '../core/store';
import { listToolServers, toolHanded, type ToolServer } from '../core/toolservers';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What each notification is about, as the row of its switch says it. */
const NOTICE_WORDS: Record<NoticeKind, string> = {
  question: 'An agent asks a question',
  turnEnd: 'An agent finished its turn',
  checksFailed: 'The checks of a merge request failed',
  readyToMerge: 'A merge request became ready to merge',
};

/** Where an agent comes from, as the small tag next to its name says it. */
function originOf(agent: Pick<AgentSetting, 'own' | 'changed'>): string {
  if (agent.own) return 'Yours';
  return agent.changed ? 'Command changed' : 'Preset';
}

const THEMES: { value: ThemeChoice; name: string }[] = [
  { value: 'dark', name: 'Dark' },
  { value: 'light', name: 'Light' },
  { value: 'system', name: 'As the computer' },
];

const drawn = {
  width: '14',
  height: '14',
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.6',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const;

/** The sections of Settings, in the order of the list at the left. Each has an address of its own. */
const SECTIONS = [
  {
    id: 'agents',
    name: 'Agents',
    mark: () => (
      <svg {...drawn}>
        <rect x="3" y="5" width="10" height="8" rx="2" />
        <path d="M8 2.5V5M6 9v.5M10 9v.5" />
      </svg>
    ),
  },
  {
    id: 'new-tasks',
    name: 'New tasks',
    mark: () => (
      <svg {...drawn}>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
        <path d="M8 5.5v5M5.5 8h5" />
      </svg>
    ),
  },
  {
    id: 'tools',
    name: 'Tool servers',
    mark: () => (
      <svg {...drawn}>
        <path d="M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11v3" />
      </svg>
    ),
  },
  {
    id: 'notifications',
    name: 'Notifications',
    mark: () => (
      <svg {...drawn}>
        <path d="M4 11V7.5a4 4 0 0 1 8 0V11l1 1.5H3zM6.5 14h3" />
      </svg>
    ),
  },
  {
    id: 'editor',
    name: 'Editor',
    mark: () => (
      <svg {...drawn}>
        <path d="M6 4.5L2.5 8 6 11.5M10 4.5l3.5 3.5-3.5 3.5" />
      </svg>
    ),
  },
  {
    id: 'abbreviations',
    name: 'Abbreviations',
    mark: () => (
      <svg {...drawn}>
        <path d="M3 4h10M3 8h6M3 12h8" />
      </svg>
    ),
  },
  {
    id: 'computer',
    name: 'Computer',
    mark: () => (
      <svg {...drawn}>
        <rect x="3" y="3.5" width="10" height="7" rx="1" />
        <path d="M1.5 13h13" />
      </svg>
    ),
  },
  {
    id: 'about',
    name: 'About',
    mark: () => (
      <svg {...drawn}>
        <circle cx="8" cy="8" r="5.5" />
        <path d="M8 7.5v3M8 5.3v.2" />
      </svg>
    ),
  },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

/** The address of a section of Settings. */
export const settingsHref = (section: SectionId) => `#/settings/${section}`;

/** The section the address names; the first one when it names none, or one there is not. */
function sectionNow(): SectionId {
  const now = route();
  const named = now.page === 'settings' ? now.section : null;
  return SECTIONS.find((section) => section.id === named)?.id ?? 'agents';
}

/**
 * A limit in percent: none, one of the offered numbers, or a number of one's own. "Another number"
 * changes nothing by itself: the number that is typed does.
 */
function LimitRow(props: {
  id: string;
  name: string;
  about: string;
  limit: number | null;
  lowest: number;
  disabled: boolean;
  onSet: (limit: number | null) => Promise<void>;
}): JSX.Element {
  /** True while "Another number" is picked and no number is set yet. */
  const [own, setOwn] = createSignal(false);
  /** What is wrong with the number that was typed. */
  const [problem, setProblem] = createSignal<string | null>(null);
  const choice = (): LimitChoice => (own() ? 'own' : choiceOf(props.limit));
  const choose = (picked: LimitChoice) => {
    setProblem(null);
    setOwn(picked === 'own');
    if (picked !== 'own') void props.onSet(picked === 'off' ? null : Number(picked));
  };
  const type = (text: string) => {
    const limit = readLimit(text, props.lowest);
    if (typeof limit === 'string') return setProblem(limit);
    setProblem(null);
    void props.onSet(limit).then(() => setOwn(choiceOf(limit) === 'own'));
  };
  return (
    <div class="stage-row setting-row">
      <div class="setting-what">
        <label class="name" for={props.id}>
          {props.name}
        </label>
        <span class="soft">{props.about}</span>
        <Show when={problem()}>
          <span class="fine bad" role="alert">
            {problem()}
          </span>
        </Show>
      </div>
      <div class="limit-choice">
        <select
          id={props.id}
          class="select-button"
          disabled={props.disabled}
          onChange={(event) => choose(event.currentTarget.value as LimitChoice)}
        >
          <option value="off" selected={choice() === 'off'}>
            No limit
          </option>
          <For each={LIMITS}>
            {(limit) => (
              <option value={String(limit)} selected={choice() === String(limit)}>
                {limit}%
              </option>
            )}
          </For>
          <option value="own" selected={choice() === 'own'}>
            Another number…
          </option>
        </select>
        <Show when={choice() === 'own'}>
          <input
            class="field limit-own mono"
            inputmode="numeric"
            aria-label={`${props.name}, in percent`}
            placeholder="80"
            value={props.limit ?? ''}
            onChange={(event) => type(event.currentTarget.value)}
          />
        </Show>
      </div>
    </div>
  );
}

/** The value of `editing` that means "the form for a new agent is open". */
const NEW = '__new__';

/** What "Try it" found, under the agent's command. */
function TriedLine(props: { name: string; found: Tried | 'trying' }): JSX.Element {
  const failed = () => props.found !== 'trying' && !props.found.ok;
  const words = () => {
    const found = props.found;
    if (found === 'trying') return `Starting ${props.name}. An agent that is downloaded first takes a while.`;
    return found.ok ? found.says : found.problem;
  };
  return (
    <span class="setting-tried" role="status" classList={{ 'text-bad': failed() }}>
      {words()}
    </span>
  );
}

/** "1 task", "3 tasks". */
const tasksWord = (count: number) => `${count} ${count === 1 ? 'task' : 'tasks'}`;

/** How an agent stands right now, in a few words: whether it is there, and what it is doing. */
function agentState(agent: AgentSetting): { tone: 'missing' | 'working' | 'quiet'; words: string } {
  if (!agent.available) return { tone: 'missing', words: 'Not installed' };
  const working = Object.values(state.tasks).filter(
    (task) =>
      task.info.agentId === agent.id && (task.info.state === 'running' || task.info.state === 'waiting_permission'),
  ).length;
  if (working > 0) return { tone: 'working', words: `Working on ${tasksWord(working)}` };
  if (agent.tasks > 0)
    return { tone: 'quiet', words: `Idle, ${agent.tasks} open ${agent.tasks === 1 ? 'task' : 'tasks'}` };
  if (!agent.spendsTokens) return { tone: 'quiet', words: 'Costs nothing' };
  return { tone: 'quiet', words: 'No open tasks' };
}

/** The head of a section: its name, a few words of how it stands, what is done to it as a whole, and what it is. */
function SectionHead(props: { title: string; count?: string; note: JSX.Element; children?: JSX.Element }): JSX.Element {
  return (
    <>
      <div class="settings-head">
        <h2 class="settings-h2">{props.title}</h2>
        <Show when={props.count}>
          <span class="soft settings-count">{props.count}</span>
        </Show>
        <span class="grow" />
        {props.children}
      </div>
      <p class="soft settings-note">{props.note}</p>
    </>
  );
}

/**
 * What holds for the whole editor, a section at a time: the agents, what a new task starts with,
 * tool servers, notifications, the editor, abbreviations, the computer, and what the editor is.
 * The list of sections stays at the left; each section has an address of its own.
 */
export function Settings(): JSX.Element {
  // A store, so that reading the settings again leaves every row that did not change as it is:
  // a form that is being typed into must not be drawn anew because something else changed.
  // It opens on what it showed last time, and reads again behind that.
  const [kept, setKept] = createStore<{ settings: SettingsState | null }>({
    settings: recallCopy<SettingsState>('settings'),
  });
  const settings = () => kept.settings;
  const setKnown = (now: SettingsState) => setKept('settings', reconcile(rememberCopy('settings', now), { key: 'id' }));
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  /** The agent whose form is open, `NEW` for the form of a new one, `null` for none. */
  const [editing, setEditing] = createSignal<string | null>(null);
  /** True while the catalog of ready-made agents is open. */
  const [picking, setPicking] = createSignal(false);
  const [name, setName] = createSignal('');
  const [short, setShort] = createSignal('');
  const [program, setProgram] = createSignal('');
  const [args, setArgs] = createSignal('');
  const [env, setEnv] = createSignal('');
  /** Whether the agent in the form runs in a terminal because it speaks no protocol. */
  const [inTerminal, setInTerminal] = createSignal(false);
  /** What "Try it" found for each agent it was pressed on; "trying" while it runs. */
  const [tried, setTried] = createSignal<Record<string, Tried | 'trying'>>({});
  /** What this browser says about showing notifications. */
  const [allowed, setAllowed] = createSignal<Permission>(permission());
  /** Why the browser did not let notifications be turned on, when it did not. */
  const [refused, setRefused] = createSignal<string | null>(null);
  /** The tool servers, for the list of sections and the side of Agents. Tool servers itself keeps its own. */
  const [tools, setTools] = createSignal<ToolServer[] | null>(recall<ToolServer[]>('settings.tools'));

  const section = sectionNow;
  // A form or catalog left open in one section is not waiting in it when the user comes back.
  createEffect(
    on(
      section,
      () => {
        setEditing(null);
        setPicking(false);
      },
      { defer: true },
    ),
  );

  const load = async () => {
    try {
      setKnown(await getSettings());
    } catch (error) {
      setProblem(message(error));
    }
  };
  const loadTools = async () => {
    try {
      setTools(await listToolServers());
    } catch {
      // The section of its own says what went wrong; here only a count is missing.
    }
  };
  onMount(() => {
    void load();
    void loadTools();
    const stop = core.onEvent((event) => {
      // Another window changed something, or the helper that keeps the computer awake started or ended.
      if (event.event === 'settings.changed' || event.event === 'link.open') void load();
      if (event.event === 'tools.changed' || event.event === 'link.open') void loadTools();
    });
    onCleanup(stop);
  });

  /** Does one thing at a time and says what went wrong. The work answers the settings as they are afterwards. */
  const act = async (work: () => Promise<SettingsState | void>) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      const now = await work();
      if (now) setKnown(now);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  // ----- agents -----

  const openForm = (agent: AgentSetting | null) => {
    setName(agent?.name ?? '');
    setShort(agent?.short ?? '');
    setProgram(agent?.program ?? '');
    setArgs(joinArgs(agent?.args ?? []));
    setEnv(envText(agent?.env ?? []));
    setInTerminal(agent?.speaks === 'terminal');
    setEditing(agent?.id ?? NEW);
    setProblem(null);
  };

  const save = (agent: AgentSetting | null) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const read = parseEnv(env());
      if (read.problem) throw new Error(read.problem);
      const saved = await saveAgent({
        id: agent?.id,
        name: name().trim(),
        // Left empty, the mark is made from the name.
        short: short().trim() || shortFor(name()),
        program: program().trim(),
        args: splitArgs(args()),
        env: read.env,
        terminal: inTerminal(),
      });
      setEditing(null);
      forgetTry(saved.saved);
      return saved;
    });

  /** What "Try it" found for an agent says nothing about a command it no longer has. */
  const forgetTry = (agentId: string) =>
    setTried((now) => Object.fromEntries(Object.entries(now).filter(([id]) => id !== agentId)));

  const putBack = (agent: AgentSetting) =>
    act(async () => {
      const now = await resetAgent(agent.id);
      forgetTry(agent.id);
      return now;
    });

  const tryIt = async (agent: AgentSetting) => {
    setTried((now) => ({ ...now, [agent.id]: 'trying' }));
    try {
      const found = await tryAgent(agent.id);
      setTried((now) => ({ ...now, [agent.id]: found }));
    } catch (error) {
      setTried((now) => ({ ...now, [agent.id]: { ok: false, problem: message(error) } }));
    }
  };

  // ----- notifications -----

  const turnNotifications = (on: boolean) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      setRefused(null);
      // In a browser the browser has to agree first. The app shows them itself and asks nobody here.
      if (on && !settings()?.notifications.byApp) {
        const answer = await askPermission();
        setAllowed(answer);
        const why = refusal(answer);
        if (why) {
          setRefused(why);
          return;
        }
      }
      return setSettings({ notifications: { on } });
    });

  /** The fields of the form, for a new agent or for the command of one that is there. */
  const form = (agent: AgentSetting | null) => (
    <form
      class="agent-form"
      classList={{ card: !agent }}
      aria-label={agent ? `The command of ${agent.name}` : 'A new agent'}
      onSubmit={(event) => {
        event.preventDefault();
        void save(agent);
      }}
    >
      <Show when={!agent || agent.own}>
        <div class="agent-field">
          <label for="agent-name">Name</label>
          <input
            id="agent-name"
            class="field"
            placeholder="My agent"
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </div>
        <div class="agent-field">
          <label for="agent-short">Short name: one or two letters for the mark next to its lines</label>
          <input
            id="agent-short"
            class="field narrow"
            maxlength="2"
            placeholder={shortFor(name()) || 'My'}
            value={short()}
            onInput={(event) => setShort(event.currentTarget.value)}
          />
        </div>
      </Show>
      <div class="agent-field">
        <label for="agent-program">Program</label>
        <input
          id="agent-program"
          class="field mono"
          placeholder="npx"
          spellcheck={false}
          value={program()}
          onInput={(event) => setProgram(event.currentTarget.value)}
        />
      </div>
      <div class="agent-field">
        <label for="agent-args">Arguments, as on a command line</label>
        <input
          id="agent-args"
          class="field mono"
          placeholder="-y @agentclientprotocol/claude-agent-acp"
          spellcheck={false}
          value={args()}
          onInput={(event) => setArgs(event.currentTarget.value)}
        />
      </div>
      <div class="agent-field whole">
        <label for="agent-env">Environment: one NAME=value on a line</label>
        <textarea
          id="agent-env"
          class="git-message mono"
          rows="2"
          spellcheck={false}
          value={env()}
          onInput={(event) => setEnv(event.currentTarget.value)}
        />
      </div>
      <Show when={!agent || agent.own}>
        <label class="setting-check whole">
          <input
            type="checkbox"
            checked={inTerminal()}
            onChange={(event) => setInTerminal(event.currentTarget.checked)}
          />
          It runs in a terminal: it does not speak the Agent Client Protocol
        </label>
      </Show>
      <span class="fine whole">
        <Show
          when={inTerminal()}
          fallback="The command has to speak the Agent Client Protocol on its input and output."
        >
          The program is started in a terminal in the task's folder, and your messages are typed into it. Write{' '}
          <code>{'{message}'}</code> among the arguments where the program takes a first message: it is then started
          with yours, and a question it opens with (whether to trust the folder, say) waits for you instead of being
          answered by what was typed. Its turn is taken to be over when it has printed nothing for a moment. It gets no
          pictures and none of the editor's own tools, and what it does is shown in its terminal, not as a conversation.
        </Show>{' '}
        It is used from the agent's next start; an agent that is running goes on as it was started.
      </span>
      <div class="actions whole agent-form-do">
        <button type="button" class="btn small ghost" onClick={() => setEditing(null)}>
          Cancel
        </button>
        <button type="submit" class="btn small primary" disabled={busy()}>
          {agent ? 'Save the command' : 'Add the agent'}
        </button>
      </div>
    </form>
  );

  /** One agent: its mark, its name and command, how it stands, and what can be done with it. */
  const agentRow = (agent: AgentSetting) => (
    <div class="agent-set" classList={{ open: editing() === agent.id }} role="group" aria-label={agent.name}>
      <Chip agentId={agent.id} short={agent.short} />
      <div class="agent-set-what">
        <span class="setting-head">
          <span class="name">{agent.name}</span>
          <span class="tag">{originOf(agent)}</span>
          <Show when={agent.speaks === 'terminal'}>
            <span class="tag">In a terminal</span>
          </Show>
        </span>
        <code class="setting-command agent-set-command" title={commandLine(agent)}>
          {commandLine(agent)}
        </code>
        <Show when={agent.about}>
          <span class="fine">{agent.about}</span>
        </Show>
        <Show when={agent.env.length > 0}>
          <span class="fine">With {agent.env.map(([variable]) => variable).join(', ')} set.</span>
        </Show>
        <Show when={agent.note}>
          <span class="fine">{agent.note}</span>
        </Show>
        <Show when={tried()[agent.id]}>{(found) => <TriedLine name={agent.name} found={found()} />}</Show>
      </div>
      <span class={`agent-set-state ${agentState(agent).tone}`}>
        <span class="agent-set-dot" aria-hidden="true" />
        {agentState(agent).words}
      </span>
      <div class="actions agent-set-do">
        <button
          type="button"
          class="btn tiny"
          disabled={tried()[agent.id] === 'trying'}
          onClick={() => void tryIt(agent)}
        >
          Try it
        </button>
        <button
          type="button"
          class="btn tiny"
          aria-expanded={editing() === agent.id}
          onClick={() => (editing() === agent.id ? setEditing(null) : openForm(agent))}
        >
          Change
        </button>
        <Show when={agent.changed}>
          <button
            type="button"
            class="btn tiny ghost"
            disabled={busy()}
            title="Go back to the command the editor comes with"
            onClick={() => putBack(agent)}
          >
            Put back
          </button>
        </Show>
        <Show when={agent.own}>
          <button
            type="button"
            class="btn tiny ghost"
            disabled={busy()}
            onClick={() => act(() => removeAgent(agent.id))}
          >
            Remove
          </button>
        </Show>
      </div>
      <Show when={editing() === agent.id}>{form(agent)}</Show>
    </div>
  );

  /** What stands at the right of a section in the list: a number, or a word of how it stands. */
  const railNote = (id: SectionId): JSX.Element => {
    const known = settings();
    if (!known) return null;
    const note = (text: string, mono = false) => (
      <span class="settings-link-note" classList={{ mono }}>
        {text}
      </span>
    );
    switch (id) {
      case 'agents':
        return note(String(known.agents.length), true);
      case 'tools': {
        const list = tools();
        if (!list) return null;
        const empty = list.filter((server) => server.on && toolHanded(server).empty.length > 0).length;
        return (
          <span class="settings-link-note">
            <Show when={empty > 0}>
              <span
                class="settings-dot"
                role="img"
                aria-label={`${empty} ${empty === 1 ? 'is' : 'are'} not filled in`}
              />
            </Show>
            <Show when={list.length > 0}>
              <span class="mono">{list.length}</span>
            </Show>
          </span>
        );
      }
      case 'notifications':
        return note(known.notifications.on ? 'On' : 'Off');
      case 'abbreviations':
        return (known.editor?.snippets.length ?? 0) > 0 ? note(String(known.editor!.snippets.length), true) : null;
      case 'computer':
        return known.keepAwake.on ? note('Kept awake') : null;
      case 'about':
        return state.app?.version ? note(state.app.version, true) : null;
      default:
        return null;
    }
  };

  return (
    <div class="settings">
      <div class="settings-rail">
        <h1 class="settings-title">Settings</h1>
        <p class="fine settings-said">Kept by the core. A change holds at once.</p>
        <nav aria-label="Settings sections">
          <ul class="settings-links">
            <For each={SECTIONS}>
              {(one) => (
                <li>
                  <a
                    class="settings-link"
                    href={settingsHref(one.id)}
                    aria-current={section() === one.id ? 'page' : undefined}
                  >
                    {one.mark()}
                    <span class="grow">{one.name}</span>
                    {railNote(one.id)}
                  </a>
                </li>
              )}
            </For>
          </ul>
        </nav>
        <div class="settings-help settings-budget">
          <h2 class="settings-help-title">Budget and rules</h2>
          <p class="fine">The daily budget and the rules given to agents are on Agents, next to what they cost.</p>
          <a class="settings-more" href="#/agents">
            Open Agents
          </a>
        </div>
      </div>

      <main class="page settings-main">
        <Show when={problem()}>
          <p class="banner danger flush settings-problem" role="alert">
            <span class="grow">{problem()}</span>
            <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
              Dismiss
            </button>
          </p>
        </Show>
        <Show when={!settings() && !problem()}>
          <p class="soft">Reading the settings</p>
        </Show>

        <Show when={settings()}>
          {(known) => (
            <Which>
              <Match when={section() === 'agents'}>
                <div class="settings-body with-side">
                  <section class="settings-section" aria-label="Agents">
                    <SectionHead
                      title="Agents"
                      count={`${known().agents.length} set up, ${known().agents.filter((agent) => agent.available).length} installed`}
                      note="A command line that speaks the Agent Client Protocol, or a program in a terminal. Every task starts its own."
                    >
                      <div class="actions">
                        <button
                          type="button"
                          class="btn small"
                          aria-expanded={picking()}
                          onClick={() => {
                            setPicking(!picking());
                            setEditing(null);
                          }}
                        >
                          Pick one that is ready
                        </button>
                        <button
                          type="button"
                          class="btn small ghost"
                          aria-expanded={editing() === NEW}
                          onClick={() => {
                            setPicking(false);
                            if (editing() === NEW) setEditing(null);
                            else openForm(null);
                          }}
                        >
                          <Icon.Plus />
                          Add an agent
                        </button>
                      </div>
                    </SectionHead>
                    <Show when={picking()}>
                      <AgentCatalog
                        existingNames={() => known().agents.map((agent) => agent.name)}
                        onAdded={(saved) => setKnown(saved)}
                        onClose={() => setPicking(false)}
                      />
                    </Show>
                    <Show when={editing() === NEW}>{form(null)}</Show>
                    <div class="stage settings-card">
                      <For each={known().agents}>{(agent) => agentRow(agent)}</For>
                    </div>
                    <p class="fine settings-foot">
                      {known().defaultAgent
                        ? `A new task starts with ${known().agents.find((agent) => agent.isDefault)?.name ?? 'the agent chosen'}.`
                        : 'A new task starts with the agent you used last, or the first that is installed.'}{' '}
                      <a class="settings-more" href={settingsHref('new-tasks')}>
                        Change it in New tasks
                      </a>
                    </p>
                  </section>
                  <aside class="settings-side" aria-label="About agents">
                    <div class="settings-help">
                      <h3 class="settings-help-title">How an agent is started</h3>
                      <ol class="settings-steps">
                        <li>Once for every task, in the task’s own working copy and branch.</li>
                        <li>
                          A program in a terminal gets the task’s first message where <code>{'{message}'}</code> stands.
                        </li>
                        <li>Try it starts the agent once and says what it answered.</li>
                        <li>A changed command is used from the next start; an agent that runs goes on as it was.</li>
                        <li>Put back returns a preset to the command the editor comes with.</li>
                      </ol>
                    </div>
                    <div class="settings-help">
                      <div class="settings-help-top">
                        <h3 class="settings-help-title">Tool servers</h3>
                        <a class="settings-more" href={settingsHref('tools')}>
                          Open
                        </a>
                      </div>
                      <p class="fine">
                        Handed to every agent that speaks the protocol, next to the editor’s own tools.
                      </p>
                      <Show when={tools()}>
                        {(list) => (
                          <Show when={list().length > 0} fallback={<p class="fine">None yet.</p>}>
                            <ul class="settings-tools">
                              <For each={list()}>
                                {(server) => {
                                  const empty = () => server.on && toolHanded(server).empty.length > 0;
                                  return (
                                    <li classList={{ off: !server.on, unfilled: empty() }}>
                                      <span class="agent-set-dot" aria-hidden="true" />
                                      <span class="grow">{server.name}</span>
                                      <span class="fine">{!server.on ? 'Off' : empty() ? 'Not filled in' : 'On'}</span>
                                    </li>
                                  );
                                }}
                              </For>
                            </ul>
                          </Show>
                        )}
                      </Show>
                    </div>
                  </aside>
                </div>
              </Match>

              <Match when={section() === 'new-tasks'}>
                <div class="settings-body">
                  <section class="settings-section" aria-label="New tasks">
                    <SectionHead title="New tasks" note="What a new task, and a new project, start with." />
                    <div class="stage settings-card">
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <label class="name" for="default-agent">
                            A new task starts with
                          </label>
                          <span class="soft">Home has it picked for every new task; another can be chosen there.</span>
                        </div>
                        <select
                          id="default-agent"
                          class="select-button"
                          disabled={busy()}
                          onChange={(event) => {
                            const id = event.currentTarget.value || null;
                            void act(() => setSettings({ defaultAgent: id }));
                          }}
                        >
                          <option value="" selected={known().defaultAgent === null}>
                            The agent you used last, or the first that is installed
                          </option>
                          <For each={known().agents}>
                            {(agent) => (
                              <option value={agent.id} selected={agent.isDefault} disabled={!agent.available}>
                                {agent.name}
                                {agent.available ? '' : ' (not installed)'}
                              </option>
                            )}
                          </For>
                        </select>
                      </div>
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <span class="name">Format files on save in new projects</span>
                          <span class="soft">
                            Saving tidies the file first, where a language server can. This is what a new project starts
                            with: each project has its own switch under its code, and a project you have already keeps
                            what it has.
                          </span>
                        </div>
                        <Switch
                          on={known().formatOnSave}
                          label="Format files on save in new projects"
                          disabled={busy()}
                          onChange={(on) => act(() => setSettings({ formatOnSave: on }))}
                        />
                      </div>
                    </div>
                  </section>
                </div>
              </Match>

              <Match when={section() === 'tools'}>
                <div class="settings-body">
                  <ToolServers />
                </div>
              </Match>

              <Match when={section() === 'notifications'}>
                <div class="settings-body">
                  <section class="settings-section" aria-label="Notifications">
                    <SectionHead
                      title="Notifications"
                      count={known().notifications.on ? 'On' : 'Off'}
                      note="What you are told while the editor is not in front."
                    />
                    <div class="stage settings-card">
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <span class="name">Tell me what happens while I am not looking</span>
                          <span class="soft">
                            {known().notifications.byApp
                              ? 'The app shows them as notifications of the system, with its window closed too.'
                              : 'This browser shows them. Turning them on asks it for permission; a click on one brings this window forward and opens the task.'}
                          </span>
                        </div>
                        <Switch
                          on={known().notifications.on}
                          label="Notifications"
                          disabled={busy()}
                          onChange={turnNotifications}
                        />
                      </div>
                      <Show when={refused()}>
                        <p class="stage-row plain danger" role="alert">
                          {refused()}
                        </p>
                      </Show>
                      <Show when={known().notifications.on && !known().notifications.byApp && allowed() !== 'granted'}>
                        <div class="stage-row setting-row" role="status">
                          <span class="setting-what soft">
                            They are on, but this browser has not been allowed to show them, so nothing is shown here.
                          </span>
                          <button
                            type="button"
                            class="btn small"
                            disabled={busy()}
                            onClick={() => turnNotifications(true)}
                          >
                            Allow in this browser
                          </button>
                        </div>
                      </Show>
                      <For each={NOTICE_KINDS}>
                        {(kind) => (
                          <div class="stage-row setting-row">
                            <span class="setting-what">{NOTICE_WORDS[kind]}</span>
                            <Switch
                              on={known().notifications.on && known().notifications[kind]}
                              label={NOTICE_WORDS[kind]}
                              disabled={busy() || !known().notifications.on}
                              onChange={(on) => act(() => setSettings({ notifications: { [kind]: on } }))}
                            />
                          </div>
                        )}
                      </For>
                    </div>
                    <p class="fine settings-foot">
                      Nothing is told while a window of the editor is in front, and each thing is told once. While
                      either of the two about merge requests is on, the core asks GitHub or GitLab how they stand about
                      once a minute.
                    </p>
                  </section>
                </div>
              </Match>

              <Match when={section() === 'editor'}>
                <div class="settings-body">
                  <section class="settings-section" aria-label="Editor">
                    <SectionHead
                      title="Editor"
                      note="How the code looks and how typing in it goes, in every task and every project."
                    />
                    <div class="stage settings-card">
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <label class="name" for="theme-choice">
                            Theme
                          </label>
                          <span class="soft">
                            Dark is the editor as it was designed. "As the computer" follows the system and changes with
                            it. This is kept in this browser, so another browser, or the app, has a choice of its own.
                          </span>
                        </div>
                        <select
                          id="theme-choice"
                          class="select-button"
                          onChange={(event) => chooseTheme(event.currentTarget.value as ThemeChoice)}
                        >
                          <For each={THEMES}>
                            {(theme) => (
                              <option value={theme.value} selected={themeChoice() === theme.value}>
                                {theme.name}
                              </option>
                            )}
                          </For>
                        </select>
                      </div>
                      {/* What was shown last time may be from before the editor had these settings. */}
                      <Show when={known().editor}>
                        {(editing) => <EditingSettings editing={editing()} onChanged={setKnown} />}
                      </Show>
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <span class="name">Offer a rule after a correction</span>
                          <span class="soft">
                            When you rewrite a line an agent wrote, the conversation asks whether to make a rule of it.
                            Off, nobody is asked. On, a project where you pressed “Stop asking here” stays quiet all the
                            same.
                          </span>
                        </div>
                        <Switch
                          on={known().ruleOffers}
                          label="Offer a rule after a correction"
                          disabled={busy()}
                          onChange={(on) => act(() => setSettings({ ruleOffers: on }))}
                        />
                      </div>
                    </div>
                  </section>
                </div>
              </Match>

              <Match when={section() === 'abbreviations'}>
                <div class="settings-body">
                  <section class="settings-section" aria-label="Abbreviations">
                    <SectionHead
                      title="Abbreviations"
                      count={
                        (known().editor?.snippets.length ?? 0) > 0
                          ? `${known().editor!.snippets.length} of your own`
                          : undefined
                      }
                      note="A few letters that stand for a whole piece of code: the editor's own, yours, and those a project brings."
                    />
                    <div class="stage settings-card">
                      <Show
                        when={known().editor}
                        fallback={<p class="stage-row fine">Reading what the editor offers</p>}
                      >
                        {(editing) => <EditingSettings editing={editing()} onChanged={setKnown} part="abbreviations" />}
                      </Show>
                    </div>
                  </section>
                </div>
              </Match>

              <Match when={section() === 'computer'}>
                <div class="settings-body">
                  <section class="settings-section" aria-label="Computer">
                    <SectionHead
                      title="Computer"
                      note="How much of this computer the agents may take, and whether it may sleep while they work."
                    />
                    <div class="stage settings-card">
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <span class="name">Keep the computer awake while an agent works</span>
                          <span class="soft">
                            {known().keepAwake.available
                              ? `Runs ${known().keepAwake.how} for as long as an agent is working and ends it when the last one stops. Closing the lid still puts the computer to sleep.`
                              : known().keepAwake.note}
                          </span>
                          <Show when={known().keepAwake.active}>
                            <span class="fine" role="status">
                              An agent is working: the computer is being kept awake right now.
                            </span>
                          </Show>
                        </div>
                        <Switch
                          on={known().keepAwake.on}
                          label="Keep the computer awake while an agent works"
                          // One that was on before the helper went missing can still be turned off.
                          disabled={busy() || (!known().keepAwake.available && !known().keepAwake.on)}
                          onChange={(on) => act(() => setSettings({ keepAwake: on }))}
                        />
                      </div>
                      <LimitRow
                        id="cpu-limit"
                        name="Limit on the processor"
                        about={
                          known().cpuLimit.available
                            ? `How busy the whole computer may get, all processors together, averaged over ${known().cpuLimit.window} s. Over the limit the editor starts nothing new by itself and holds tasks back one at a time: it asks the agent of the heaviest task to lighten the load, ${known().cpuLimit.canSlow ? 'slows that task’s commands down, ' : ''}gives the containers of its services less of the processor, and holds its next turn. The task on screen and the last task at work are never held back. The header shows the load and what is held; 100% limits nothing and only shows the load.`
                            : (known().cpuLimit.note ?? '')
                        }
                        limit={known().cpuLimit.limit}
                        lowest={known().cpuLimit.lowest}
                        disabled={busy() || !known().cpuLimit.available}
                        onSet={(limit) => act(() => setSettings({ cpuLimit: limit }))}
                      />
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <span class="name">A lower limit on battery</span>
                          <span class="soft">
                            While the computer runs on its battery, the limit on the processor is{' '}
                            {known().cpuLimit.lowerBy} points lower: less work at once, a longer charge and a cooler
                            machine. Plugged in, the limit is the one you set.
                          </span>
                        </div>
                        <Switch
                          on={known().cpuLimit.onBattery}
                          label="A lower limit on battery"
                          disabled={busy() || !known().cpuLimit.available}
                          onChange={(on) => act(() => setSettings({ cpuLimitOnBattery: on }))}
                        />
                      </div>
                      <LimitRow
                        id="memory-limit"
                        name="Limit on memory"
                        about={
                          known().memoryLimit.available
                            ? 'How full memory may get: the computer’s, and Docker’s own where Docker keeps a virtual machine of a set size, each by itself. Over the limit the editor starts nothing new by itself, asks the agent of the task that holds most to stop what it does not need, and holds that task’s next turn. Slowing things down frees no memory, so nothing is slowed for it. A computer keeps its memory well filled on purpose: watch the number in the header for a while before choosing a limit.'
                            : (known().memoryLimit.note ?? '')
                        }
                        limit={known().memoryLimit.limit}
                        lowest={known().memoryLimit.lowest}
                        disabled={busy() || !known().memoryLimit.available}
                        onSet={(limit) => act(() => setSettings({ memoryLimit: limit }))}
                      />
                    </div>
                  </section>
                </div>
              </Match>

              <Match when={section() === 'about'}>
                <div class="settings-body">
                  <section class="settings-section" aria-label="About">
                    <SectionHead
                      title="About"
                      count={state.app?.version ? `version ${state.app.version}` : undefined}
                      note="Agent Editor: what it is, where it keeps its data, and its first-run setup."
                    />
                    <div class="stage settings-card">
                      <div class="stage-row setting-row">
                        <span class="setting-what">Agent Editor</span>
                        <span class="mono">version {state.app?.version ?? 'unknown'}</span>
                      </div>
                      <div class="stage-row setting-row about-first-run">
                        <div class="setting-what">
                          <span class="name">The first-run setup and its hints</span>
                          <span class="soft">
                            Connecting agents and services and adding a project, step by step, as on the first day; then
                            the hints on Home, a task and Issues.
                          </span>
                        </div>
                        <button type="button" class="btn small" onClick={() => void showOnboardingAgain()}>
                          Open it again
                        </button>
                      </div>
                      <div class="stage-row setting-row">
                        <div class="setting-what">
                          <span class="name">Where the data lives</span>
                          <code class="setting-command">{state.app?.dataDir}</code>
                          <span class="soft">
                            Projects, tasks, conversations, these settings and the working copies of tasks are in this
                            folder, on this computer.
                          </span>
                        </div>
                      </div>
                    </div>
                  </section>
                </div>
              </Match>
            </Which>
          )}
        </Show>
      </main>
    </div>
  );
}
