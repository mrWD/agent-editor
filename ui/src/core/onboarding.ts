import { createSignal } from 'solid-js';
import { core } from './client';
import { isByHand, type AgentDef, type Integrations, type Task } from './store';
import type { Part, TourStep } from './tour';

/**
 * The first run: what a user sees when they open the editor for the first
 * time. Three dialogs connect things (agents, code, a tracker); between them,
 * hints on the interface itself show where the connected things are now: on
 * Home before a first task, in that task once its agent has had a turn, and
 * on Issues.
 *
 * This file holds what the first run knows without drawing anything: whether
 * it is open, the ready-made agents it offers, the order of its stages, and
 * the words of its hints. The core keeps the one switch (shown already, or not
 * yet).
 */

/** The programs the core looks for on this computer: where each is, or `null`. */
export type Found = Record<string, string | null>;

export type FirstRun = { done: boolean; programs: Found };

/** What a project's folder holds. */
export type Glance = {
  name: string;
  path: string;
  git: boolean;
  /** "GitHub", "GitLab" or "Bitbucket", when its remote is on one of them. */
  host: string | null;
  server: string | null;
  repository: string | null;
  /** The scripts the Run tab can start. */
  scripts: string[];
  compose: boolean;
  /** The project's own checks, by title. */
  checks: string[];
};

/** Whether the first run is under way: a dialog of its setup or a hint of its tour is on screen. */
export const [onboardingOpen, setOnboardingOpen] = createSignal(false);
/** True while a part of the tour waits for something to happen first (an agent's first turn), and covers nothing. */
export const [onboardingWaits, setOnboardingWaits] = createSignal(false);
/** Whether the first run covers the page, so that nothing behind it may take a key: open, and not only waiting. */
export const onboardingCovers = () => onboardingOpen() && !onboardingWaits();

export function getFirstRun() {
  return core.request<FirstRun>('onboarding.get', { programs: PROGRAMS_WANTED });
}

export function glanceAt(projectId: string) {
  return core.request<Glance>('onboarding.project', { projectId });
}

/** Closes the dialog for good: done, or put aside. It can be brought back from Settings. */
export async function finishOnboarding() {
  setOnboardingOpen(false);
  await core.request('onboarding.set', { done: true });
}

/** Brings the dialog back, as Settings offers. */
export async function showOnboardingAgain() {
  await core.request('onboarding.set', { done: false });
  setOnboardingOpen(true);
}

// ----- ready-made agents -----

/** One thing a ready-made agent asks the user for. */
export type Ask = {
  id: string;
  label: string;
  placeholder?: string;
  /** What the field starts with. */
  value?: string;
  /** A key: typed into a field that hides it. */
  secret?: boolean;
  /** May be left empty. */
  optional?: boolean;
};

/** An agent as `agents.save` takes it. */
export type NewAgent = {
  name: string;
  short: string;
  program: string;
  args: string[];
  env: [string, string][];
  terminal: boolean;
};

/** Where the dialog lists a ready-made agent. */
export type Group = 'terminal' | 'protocol' | 'key' | 'models' | 'local';

/**
 * A ready-made agent: a command the user would otherwise have to know and type
 * in Settings. The editor calls no model itself, so a key or a model of
 * another maker is connected by giving it to an agent, in the agent's
 * environment.
 */
export type Preset = {
  id: string;
  group: Group;
  title: string;
  about: string;
  /** The programs that start it: the first of them found on this computer is used. */
  needs: string[];
  asks: Ask[];
  /** `program` is the one of `needs` that was found. */
  build: (given: Record<string, string>, program: string) => NewAgent;
};

/** The mark next to an agent's lines: the first letters of its first two words, or of its one word. */
function markOf(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const mark = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? 'Ag').slice(0, 2);
  return mark.charAt(0).toUpperCase() + mark.slice(1).toLowerCase();
}

const NPX = 'npx';
/** What `npx` is given to start an agent that is fetched when first used. */
const fetched = (...rest: string[]) => ['-y', ...rest];
const CLAUDE_ACP = fetched('@agentclientprotocol/claude-agent-acp');

// ----- programs in a terminal -----

/**
 * Command-line agents, by the program each is started with. One that is on
 * this computer can be an agent in a terminal as it is, with its own sign-in.
 * `first` is where the program takes a first message on its command line;
 * without it the message is typed once the program has started.
 */
const PROGRAMS: { name: string; programs: string[]; args?: string[]; first?: string[] }[] = [
  { name: 'Claude Code', programs: ['claude'], first: ['{message}'] },
  { name: 'Codex', programs: ['codex'], first: ['{message}'] },
  { name: 'Cursor', programs: ['cursor-agent'], first: ['{message}'] },
  { name: 'Antigravity', programs: ['agy'], first: ['-i', '{message}'] },
  { name: 'Gemini CLI', programs: ['gemini'], first: ['{message}'] },
  { name: 'GitHub Copilot', programs: ['copilot'], first: ['-i', '{message}'] },
  { name: 'OpenCode', programs: ['opencode'], first: ['--prompt', '{message}'] },
  { name: 'Qwen Code', programs: ['qwen'] },
  { name: 'Kimi Code', programs: ['kimi', 'kimi-code'] },
  { name: 'Qoder', programs: ['qodercli', 'qoder'] },
  { name: 'CodeBuddy', programs: ['codebuddy', 'cbc'], first: ['{message}'] },
  { name: 'Trae', programs: ['traecli'], first: ['--', '{message}'] },
  { name: 'MiMo Code', programs: ['mimo'] },
  { name: 'Grok', programs: ['grok'], first: ['--', '{message}'] },
  { name: 'Factory Droid', programs: ['droid'], first: ['{message}'] },
  { name: 'Amp', programs: ['amp'] },
  { name: 'goose', programs: ['goose'] },
  { name: 'aider', programs: ['aider'] },
  { name: 'Crush', programs: ['crush'] },
  { name: 'Auggie', programs: ['auggie'] },
  { name: 'Cline', programs: ['cline'] },
  { name: 'Kiro', programs: ['kiro-cli'], args: ['chat', '--tui'] },
  { name: 'Kilo', programs: ['kilo'] },
  { name: 'Mistral Vibe', programs: ['vibe', 'mistral-vibe'] },
  { name: 'Devin', programs: ['devin'], first: ['--', '{message}'] },
  { name: 'Pi', programs: ['pi'], first: ['{message}'] },
  { name: 'Continue', programs: ['cn'] },
  { name: 'OpenClaude', programs: ['openclaude'], first: ['{message}'] },
];

const TERMINAL: Preset[] = PROGRAMS.map((one) => ({
  id: `${one.programs[0]}-terminal`,
  group: 'terminal',
  title: `${one.name} in a terminal`,
  about: `The ${one.programs[0]} program you already use, with its own sign-in and settings.`,
  needs: one.programs,
  asks: [],
  build: (_given, program) => ({
    name: `${one.name} (terminal)`,
    short: markOf(one.name),
    program,
    args: [...(one.args ?? []), ...(one.first ?? [])],
    env: [],
    terminal: true,
  }),
}));

// ----- agents that speak the protocol -----

/**
 * Agents that speak the Agent Client Protocol, as its registry lists them
 * (agentclientprotocol.com, November 2026). `npx` fetches the ones that come
 * as a package; the others need their own program on this computer.
 */
const SPEAKERS: { name: string; maker: string; program: string; args: string[]; env?: [string, string][] }[] = [
  { name: 'Cursor', maker: 'Cursor', program: 'cursor-agent', args: ['acp'] },
  { name: 'GitHub Copilot', maker: 'GitHub', program: NPX, args: fetched('@github/copilot', '--acp') },
  {
    name: 'Qwen Code',
    maker: 'Alibaba',
    program: NPX,
    args: fetched('@qwen-code/qwen-code', '--acp', '--experimental-skills'),
  },
  { name: 'Kimi Code', maker: 'Moonshot AI', program: NPX, args: fetched('@moonshot-ai/kimi-code', 'acp') },
  { name: 'Qoder', maker: 'Qoder AI', program: NPX, args: fetched('@qoder-ai/qodercli', '--acp') },
  {
    name: 'CodeBuddy Code',
    maker: 'Tencent Cloud',
    program: NPX,
    args: fetched('@tencent-ai/codebuddy-code', '--acp'),
  },
  { name: 'MiniMax Code', maker: 'MiniMax', program: NPX, args: fetched('@minimax-ai/code', 'acp') },
  {
    name: 'GLM Agent',
    maker: 'a community agent for Zhipu’s GLM models',
    program: NPX,
    args: fetched('glm-acp-agent'),
  },
  { name: 'Grok Build', maker: 'xAI', program: NPX, args: fetched('@xai-official/grok', 'agent', 'stdio') },
  { name: 'Cline', maker: 'Cline', program: NPX, args: fetched('cline', '--acp') },
  {
    name: 'Auggie',
    maker: 'Augment Code',
    program: NPX,
    args: fetched('@augmentcode/auggie', '--acp'),
    env: [['AUGMENT_DISABLE_AUTO_UPDATE', '1']],
  },
  {
    name: 'Factory Droid',
    maker: 'Factory AI',
    program: NPX,
    args: fetched('droid', 'exec', '--output-format', 'acp-daemon'),
    env: [
      ['DROID_DISABLE_AUTO_UPDATE', 'true'],
      ['FACTORY_DROID_AUTO_UPDATE_ENABLED', 'false'],
    ],
  },
  { name: 'Kilo', maker: 'Kilo Code', program: NPX, args: fetched('@kilocode/cli', 'acp') },
  { name: 'OpenCode', maker: 'Anomaly', program: 'opencode', args: ['acp'] },
  { name: 'goose', maker: 'Block', program: 'goose', args: ['acp'] },
  { name: 'Kiro', maker: 'Amazon', program: 'kiro-cli', args: ['acp', '--agent-engine=v3'] },
  { name: 'Mistral Vibe', maker: 'Mistral AI', program: 'vibe-acp', args: [] },
  { name: 'Devin', maker: 'Cognition', program: 'devin', args: ['acp'] },
  { name: 'Amp', maker: 'a community wrapper for Amp', program: 'amp-acp', args: [] },
  { name: 'Junie', maker: 'JetBrains', program: 'junie', args: ['--acp=true'] },
];

const PROTOCOL: Preset[] = SPEAKERS.map((one) => ({
  id: `${one.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-protocol`,
  group: 'protocol',
  title: one.name,
  about:
    one.program === NPX
      ? `From ${one.maker}. Fetched with npx at its first start; it signs in its own way.`
      : `From ${one.maker}. Uses the ${one.program} program on this computer, with its own sign-in.`,
  needs: [one.program],
  asks: [],
  build: (_given, program) => ({
    name: one.name,
    short: markOf(one.name),
    program,
    args: one.args,
    env: one.env ?? [],
    terminal: false,
  }),
}));

// ----- with a key -----

const withKey = (
  id: string,
  title: string,
  about: string,
  name: string,
  args: string[],
  variable: string,
  label: string,
  placeholder?: string,
): Preset => ({
  id,
  group: 'key',
  title,
  about,
  needs: [NPX],
  asks: [{ id: 'key', label, placeholder, secret: true }],
  build: (given) => ({
    name,
    short: markOf(name),
    program: NPX,
    args,
    env: [[variable, given.key ?? '']],
    terminal: false,
  }),
});

const KEYS: Preset[] = [
  withKey(
    'claude-key',
    'Claude with an Anthropic API key',
    'Claude’s agent, paid for by the key instead of a signed-in account.',
    'Claude (API key)',
    CLAUDE_ACP,
    'ANTHROPIC_API_KEY',
    'Anthropic API key',
    'sk-ant-…',
  ),
  withKey(
    'codex-key',
    'Codex with an OpenAI API key',
    'OpenAI’s agent, paid for by the key.',
    'Codex (API key)',
    fetched('@agentclientprotocol/codex-acp'),
    'OPENAI_API_KEY',
    'OpenAI API key',
    'sk-…',
  ),
  withKey(
    'gemini-key',
    'Gemini with a Google API key',
    'Google’s agent, paid for by the key.',
    'Gemini (API key)',
    fetched('@google/gemini-cli', '--acp'),
    'GEMINI_API_KEY',
    'Gemini API key',
  ),
];

// ----- models of other makers, behind Claude's agent -----

/**
 * Claude's agent pointed at another server that speaks Anthropic's API. The
 * agent asks for a small, fast model for its own errands as well; here that
 * is the same model, for the server knows no other by Claude's names.
 */
function behindClaude(
  address: string,
  token: string,
  model: string,
  more: [string, string][] = [],
): [string, string][] {
  return [
    ['ANTHROPIC_BASE_URL', address],
    ['ANTHROPIC_AUTH_TOKEN', token],
    ['ANTHROPIC_MODEL', model],
    ['ANTHROPIC_SMALL_FAST_MODEL', model],
    ...more,
  ];
}

/**
 * Makers whose servers speak Anthropic's API, with the address each gives for
 * it. Some have another address inside China; the field can be changed.
 */
const MAKERS: { id: string; name: string; who: string; address: string; model: string; more?: [string, string][] }[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    who: 'DeepSeek',
    address: 'https://api.deepseek.com/anthropic',
    model: 'deepseek-chat',
  },
  {
    id: 'kimi',
    name: 'Kimi',
    who: 'Moonshot AI',
    address: 'https://api.moonshot.ai/anthropic',
    model: 'kimi-k2-turbo-preview',
  },
  { id: 'glm', name: 'GLM', who: 'Zhipu, through Z.ai', address: 'https://api.z.ai/api/anthropic', model: 'glm-4.6' },
  {
    id: 'qwen',
    name: 'Qwen',
    who: 'Alibaba Cloud Model Studio',
    address: 'https://dashscope-intl.aliyuncs.com/apps/anthropic',
    model: 'qwen3-coder-plus',
  },
  { id: 'minimax', name: 'MiniMax', who: 'MiniMax', address: 'https://api.minimax.io/anthropic', model: 'MiniMax-M2' },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    who: 'OpenRouter, which passes on to many makers’ models',
    address: 'https://openrouter.ai/api',
    model: 'deepseek/deepseek-chat',
    // OpenRouter asks for this one to be there and empty.
    more: [['ANTHROPIC_API_KEY', '']],
  },
];

const MODELS: Preset[] = MAKERS.map((one) => ({
  id: `${one.id}-model`,
  group: 'models',
  title: `${one.name} models`,
  about: `Claude’s agent, talking to ${one.who} with a key of yours. What you write and your code go to that service.`,
  needs: [NPX],
  asks: [
    { id: 'key', label: `${one.name} API key`, secret: true },
    { id: 'model', label: 'Model, as the service names it', placeholder: one.model },
    { id: 'address', label: 'Address of the service', value: one.address },
  ],
  build: (given) => ({
    name: `${one.name} (${given.model ?? ''})`.slice(0, 40),
    short: markOf(one.name),
    program: NPX,
    args: CLAUDE_ACP,
    env: behindClaude(given.address ?? '', given.key ?? '', given.model ?? '', one.more),
    terminal: false,
  }),
}));

const LOCAL: Preset = {
  id: 'local',
  group: 'local',
  title: 'A local or self-hosted model',
  about:
    'Claude’s agent, pointed at a server of yours that speaks Anthropic’s API: Ollama, LM Studio, LiteLLM and the like. Nothing leaves this computer when the server is on it. A small model may not manage the tools an agent needs.',
  needs: [NPX],
  asks: [
    { id: 'address', label: 'Address of the server', value: 'http://localhost:11434' },
    { id: 'model', label: 'Model, as the server names it', placeholder: 'qwen3-coder' },
    { id: 'token', label: 'Key, if the server wants one', secret: true, optional: true },
  ],
  build: (given) => ({
    name: `Local model (${given.model ?? ''})`.slice(0, 40),
    short: 'Lm',
    program: NPX,
    args: CLAUDE_ACP,
    // A server that asks for no key still has to be given something.
    env: behindClaude(given.address ?? '', given.token || 'local', given.model ?? ''),
    terminal: false,
  }),
};

export const PRESETS: Preset[] = [...TERMINAL, ...PROTOCOL, ...KEYS, ...MODELS, LOCAL];

/** Every program a ready-made agent may be started with: what the core is asked to look for. */
export const PROGRAMS_WANTED: string[] = [...new Set(PRESETS.flatMap((preset) => preset.needs))];

/** A ready-made agent with whether it can be added on this computer, why not, and the program it would use. */
export type Offer = { preset: Preset; ready: boolean; missing: string | null; program: string | null };

/**
 * The ready-made agents for this computer. One that needs a program of its
 * own (a command-line agent, in a terminal or speaking the protocol) is
 * offered only when that program is here: there is nothing to connect
 * otherwise. The ones `npx` fetches are listed either way, and say so when
 * Node is missing.
 */
export function offersFor(found: Found): Offer[] {
  return PRESETS.flatMap((preset): Offer[] => {
    const program = preset.needs.find((name) => (found[name] ?? null) !== null) ?? null;
    if (program !== null) return [{ preset, ready: true, missing: null, program }];
    if (preset.needs[0] !== NPX) return [];
    return [{ preset, ready: false, missing: 'Needs Node.js: the npx command was not found.', program: null }];
  });
}

/** The agent a preset makes of what was typed, or what is still missing. `program` is the one that was found. */
export function agentFrom(
  preset: Preset,
  typed: Record<string, string>,
  program: string = preset.needs[0] ?? '',
): { agent: NewAgent } | { problem: string } {
  const given: Record<string, string> = {};
  for (const ask of preset.asks) {
    const value = (typed[ask.id] ?? ask.value ?? '').trim();
    if (value === '' && !ask.optional) return { problem: `Fill in: ${ask.label}` };
    given[ask.id] = value;
  }
  return { agent: preset.build(given, program) };
}

// ----- what you have now -----

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What the user's agents let them do, said after the step that connects agents. */
export function agentsHave(agents: AgentDef[]): string[] {
  const ready = agents.filter((agent) => agent.available);
  const real = ready.filter((agent) => agent.spendsTokens);
  const lines: string[] = [];
  if (real.length === 0) {
    lines.push(
      'The practice agent: it calls no model and costs nothing, so the editor can be tried from end to end. It writes no real code.',
    );
    return lines;
  }
  const spoken = real.filter((agent) => agent.speaks !== 'terminal');
  const typed = real.filter((agent) => agent.speaks === 'terminal');
  const names = (list: AgentDef[]) => list.map((agent) => agent.name).join(', ');
  if (spoken.length > 0) {
    lines.push(
      `${names(spoken)}: installed here. Once ${spoken.length === 1 ? 'it is' : 'they are'} signed in (“Try it” tells), ${spoken.length === 1 ? 'its' : 'their'} edits, questions and cost show in the conversation of a task, and each line of code says who wrote it.`,
    );
  }
  if (typed.length > 0) {
    lines.push(
      `${names(typed)}: ${typed.length === 1 ? 'it runs' : 'they run'} in a terminal inside the task, and what you write is typed into it.`,
    );
  }
  lines.push(
    real.length >= 2
      ? `${plural(real.length, 'agent', 'agents')} to choose from for every task. With two or more you can race them on one task and keep the best result, or let them work as a team.`
      : 'One agent for every task. Connect a second one to race two on a task or let them work as a team.',
  );
  return lines;
}

/** What the connected services give, said after the step that connects services. */
export function servicesHave(found: Integrations): string[] {
  const lines: string[] = [];
  const hosts = [found.github.signedIn ? 'GitHub' : null, found.gitlab.signedIn ? 'GitLab' : null].filter(
    (name): name is string => name !== null,
  );
  if (hosts.length > 0) {
    lines.push(
      `${hosts.join(' and ')}: the issues of your projects are listed in Issues, and a task goes from its first edit to a merged request without leaving the editor.`,
    );
  }
  if (found.bitbucket.connected) {
    lines.push(
      'Bitbucket: a task goes from its first edit to a merged pull request without leaving the editor. Its issues come from Jira or Linear.',
    );
  }
  if (found.linear.hasKey) {
    lines.push(
      'Linear: the issues assigned to you start tasks; starting one moves the issue on, and merging the task closes it.',
    );
  }
  if (found.jira.connected) {
    lines.push(
      'Jira: the issues assigned to you start tasks; starting one moves the issue on, and merging the task moves it to done.',
    );
  }
  if (found.docker.installed && found.docker.signedIn) {
    lines.push(
      'Docker: the services of a compose file run for each task by themselves, on ports of their own, from the Run tab.',
    );
  }
  if (lines.length === 0) {
    lines.push(
      'Nothing is connected yet. Tasks, the editor, checks and commits work without any of these; push and merge requests need GitHub, GitLab or Bitbucket.',
    );
  }
  return lines;
}

/** What a project's folder gives, said after the step that adds a project. */
export function projectHave(seen: Glance): string[] {
  const lines: string[] = [];
  lines.push(
    seen.git
      ? `${seen.name} is a git repository: every task gets a working copy and a branch of its own, so agents never touch your checkout.`
      : `${seen.name} is a plain folder: tasks work in the folder itself. Make it a git repository to give each task a copy of its own.`,
  );
  if (seen.host && seen.repository) {
    lines.push(`Its code lives on ${seen.host} (${seen.repository}): issues and merge requests come from there.`);
  }
  const runs = [
    ...seen.scripts.map((name) => `"${name}"`),
    ...(seen.compose ? ['the services of its compose file'] : []),
  ];
  if (runs.length > 0) lines.push(`The Run tab starts ${runs.join(', ')}.`);
  if (seen.checks.length > 0) {
    lines.push(
      `${plural(seen.checks.length, 'check', 'checks')} of its own (${seen.checks.join(', ')}) run before a task can merge.`,
    );
  }
  return lines;
}

// ----- the order of the first run -----

/**
 * The stages of the first run, in order. Three are dialogs that connect
 * something (the setup); the others are parts of the tour, hints on the
 * interface. Agents and code come first, back to back: a task needs both.
 * The tracker comes last: a task can do without one.
 */
export type Stage = 'agents' | 'code' | 'tasks' | 'review' | 'tracker' | 'issues';

/** The dialogs of the setup, in the order the counter "Set up · 2 of 3" counts them. */
export const SETUP = ['agents', 'code', 'tracker'] as const;
export type SetupStage = (typeof SETUP)[number];

/** The part of the tour a stage belongs to, or stands before: the dialogs of agents and code open Tasks. */
export function partOf(stage: Stage): Part {
  if (stage === 'review') return 'Review';
  if (stage === 'tracker' || stage === 'issues') return 'Issues';
  return 'Tasks';
}

/** "Set up · 2 of 3" for a dialog of the setup. */
export function setupCount(stage: SetupStage): string {
  return `Set up · ${SETUP.indexOf(stage) + 1} of ${SETUP.length}`;
}

/**
 * Whether the first turn of a task is over: its agent ended a turn, or stopped
 * in one to ask the user. That is when the review of it is played. A task done
 * by hand has no agent to wait for.
 */
export function firstTurnOver(task: Pick<Task, 'info' | 'turnsOver'>): boolean {
  return isByHand(task) || (task.turnsOver ?? 0) > 0 || task.info.state === 'waiting_permission';
}

/** How long something took, in a few words: "40 seconds", "6 minutes". */
export function tookWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return plural(seconds, 'second', 'seconds');
  return plural(Math.round(seconds / 60), 'minute', 'minutes');
}

// ----- the hints of the tour -----

/** What the hints on Home are written from. */
export type TasksAbout = {
  agents: AgentDef[];
  /** How many projects there are. */
  projects: number;
  /** What the first project's folder holds, once it is read. */
  glance: Glance | null;
  /** The daily budget in words ("$20.00"), `null` with none set, `undefined` while it is not known. */
  budget?: string | null;
};

/** The selectors of the new-task box on Home that the hints point at. */
const NEW_TASK = '.new-task';
const START = '.new-task button[type="submit"]';

/**
 * The hints on Home, before a first task: where a task is described, the
 * project and the agent it goes to, a race when two agents are ready, where
 * agents are watched, and Start. A hint about something that is not there is
 * left out; with neither an agent nor a project there are none at all.
 */
export function tasksHints(about: TasksAbout): TourStep[] {
  const ready = about.agents.filter((agent) => agent.available);
  if (ready.length === 0 && about.projects === 0) return [];
  const canStart = ready.length > 0 && about.projects > 0;
  const steps: TourStep[] = [
    {
      part: 'Tasks',
      target: NEW_TASK,
      route: '#/',
      title: 'Start a task here',
      text: 'Describe the task and press Start. The agent works in the task’s own copy; you read what it changed, line by line, and commit from the Changes view.',
      note: canStart
        ? 'You can type in the box now; the hint waits. Next: the project and the agent.'
        : 'You can type in the box now; the hint waits.',
      use: true,
    },
  ];
  if (about.projects > 0) {
    steps.push({
      part: 'Tasks',
      target: '.new-task select[aria-label="Project"]',
      route: '#/',
      title: 'A task starts in a project',
      text: 'Pick the project here. “Another folder” adds one more.',
      lines: about.glance ? projectHave(about.glance) : undefined,
    });
  }
  if (ready.length > 0) {
    steps.push({
      part: 'Tasks',
      target: '.new-task select[aria-label="Agent"]',
      route: '#/',
      title: 'Every task goes to one agent',
      text: 'Pick it here when you start a task. A task can be handed to another agent later, in the head of its conversation.',
      lines: agentsHave(about.agents),
    });
  }
  if (ready.length > 1) {
    steps.push({
      part: 'Tasks',
      target: '.new-task .race-toggle',
      route: '#/',
      title: 'Or to several at once',
      text: 'Race sends the same task to two or more agents, each in its own copy of the code. You compare the results and keep one.',
      note: `This hint is here because ${ready.length === 2 ? 'two' : ready.length} agents are ready.`,
    });
  }
  if (ready.length > 0) {
    steps.push({
      part: 'Tasks',
      target: '.header-nav a[href="#/agents"]',
      route: '#/',
      title: 'Who is doing what',
      text: 'Agents shows what each agent is working on, what each task cost, and the budget for a day.',
      note:
        about.budget === undefined
          ? undefined
          : about.budget === null
            ? 'There is no budget for a day yet; it is set there.'
            : `The budget is ${about.budget} a day now; it is changed there.`,
    });
  }
  if (canStart) {
    steps.push({
      part: 'Tasks',
      target: START,
      hole: NEW_TASK,
      route: '#/',
      title: 'Start it',
      text: 'Press Start: the agent begins in a copy of its own. The tour goes on in the task once its first turn is over.',
      note: 'Next goes on without a task, and leaves the review of one out.',
      use: true,
      badge: 'Press it',
    });
  }
  return steps;
}

/** What the hints in the first task are written from. */
export type ReviewAbout = {
  taskId: string;
  /** The agent's name; `null` for a task done by hand. */
  agent: string | null;
  project: string;
  /** What the task's project holds, once it is read. */
  glance: Glance | null;
  /** How many files are not as they were at the last review. */
  changed: number;
  /** How long the first turn took from Start, when the tour saw it end. */
  took: number | null;
  /** True when the review began because the agent stopped in its first turn to ask the user something. */
  asked?: boolean;
  /** Whether the task waits for the user now. */
  waits: boolean;
};

/** The word for a request on a host: GitHub has pull requests, GitLab merge requests. */
const requestOn = (host: string) => (host === 'GitLab' ? 'merge request' : 'pull request');

/**
 * The hints in the first task, once its agent's first turn is over: the
 * conversation, what it changed, the checks, from a commit to a merge, and the
 * Projects bar where every task shows what it waits for.
 */
export function reviewHints(about: ReviewAbout): TourStep[] {
  const at = (view: string) => `#/task/${about.taskId}/${view}`;
  const steps: TourStep[] = [];
  if (about.agent) {
    steps.push({
      part: 'Review',
      target: 'aside.agent-pane',
      route: at('changes'),
      title: 'What the agent did, and asks',
      text: 'Its edits, questions and cost show in the conversation. Answer in the box below. The name at the top hands the task to another agent.',
      note:
        about.took === null
          ? undefined
          : about.asked
            ? `This part waited until ${about.agent} asked you something, ${tookWords(about.took)} after Start.`
            : `This part waited for ${about.agent}’s first turn to end, ${tookWords(about.took)} after Start.`,
    });
  }
  steps.push({
    part: 'Review',
    target: 'section.center',
    route: at('changes'),
    title: 'Read what it changed',
    text:
      about.changed > 0
        ? `The files ${about.agent ? 'the agent' : 'you'} changed are on the left; here is each one, line by line, with who wrote each line: the agent or you. Revert what is wrong; the rest goes into the commit.`
        : 'The files a task changes are listed on the left, and each one is shown here, line by line, with who wrote each line: the agent or you. Nothing is changed yet.',
  });
  const checks = about.glance?.checks ?? [];
  steps.push({
    part: 'Review',
    target: '.checks-side',
    route: at('checks'),
    title: 'Checks before a merge',
    text:
      checks.length > 0
        ? `${about.project}’s own checks run on the task’s copy: ${checks.join(', ')}. While one fails it blocks the merge. “Ask agent to fix” gives it back to ${about.agent ?? 'an agent'}.`
        : `Checks run on the task’s copy before a merge. ${about.project} has no lint, type or test command of its own yet: one can be added here.`,
  });
  const host = about.glance?.host ?? null;
  steps.push({
    part: 'Review',
    target: '.uncommitted-card, section.git',
    route: at('changes'),
    title: 'From a commit to a merge',
    text:
      about.glance && !about.glance.git
        ? `${about.project} is a plain folder, so there is nothing to commit: the task works in the folder itself.`
        : host
          ? `Commit here. “Push and open a ${requestOn(host)}” sends the branch to ${host}. Once it can merge, “Merge now” merges, cleans up and closes the issue.`
          : 'Commit here: the commit goes on the task’s own branch. With the project on GitHub, GitLab or Bitbucket, its request is opened and merged from here too.',
  });
  steps.push({
    part: 'Review',
    target: 'section.rail',
    title: 'Every project and its tasks',
    text: 'Each task has a mark here that says what it waits for: the agent, your answer, checks, or a merge.',
    note: about.waits ? `The task in ${about.project} waits for you: its mark says so.` : undefined,
  });
  return steps;
}

/** What the hints on Issues are written from. */
export type IssuesAbout = {
  /** The trackers of the user's own that are connected: "Linear", "Jira", in this order. */
  trackers: string[];
  hosts: string[];
};

/** The hints on Issues: where the issues are, where they come from, and where a task from one lives. */
export function issuesHints(about: IssuesAbout): TourStep[] {
  if (about.trackers.length === 0 && about.hosts.length === 0) return [];
  const own = about.trackers[0];
  const everyOwn = about.trackers.join(' and ');
  const sources = [
    own ? `the ones assigned to you in ${everyOwn}` : null,
    about.hosts.length > 0 ? `the open issues of your projects on ${about.hosts.join(' and ')}` : null,
  ].filter((one): one is string => one !== null);
  const said = sources.join(', and ');
  return [
    {
      part: 'Issues',
      target: '.header-nav a[href="#/issues"]',
      route: '#/',
      title: 'Your issues are in Issues',
      text: `${said.charAt(0).toUpperCase()}${said.slice(1)}. Press Issues here, or Next, to look at them.`,
      press: true,
      badge: 'Press it',
    },
    own
      ? {
          part: 'Issues',
          // The tracker among the sources of the list, or in the line over the board.
          target: `.issues-connect-line.host-${own.toLowerCase()}, .issues-strip-one.host-${own.toLowerCase()}`,
          route: '#/issues',
          title: 'The issues assigned to you',
          text: `${everyOwn} ${about.trackers.length === 1 ? 'is one' : 'are two'} of the sources here: they are read ${about.trackers.length === 1 ? 'from it ' : ''}each time you open this page. “Start” turns one into a task: its title names the task, and its text is the first message to the agent.`,
        }
      : {
          part: 'Issues',
          target: '.issues-sources, .issues-strip',
          route: '#/issues',
          title: 'The issues of your projects',
          text: `They are read from ${about.hosts.join(' and ')} each time you open this page. “Start” turns one into a task: its title names the task, and its text is the first message to the agent.`,
        },
    {
      part: 'Issues',
      target: '.header-nav a[href="#/"]',
      route: '#/issues',
      title: 'A task from an issue lives on Home',
      text: own
        ? `Starting one moves the issue on in ${everyOwn}. When the task’s request is merged, the issue is closed by itself.`
        : 'When the task’s request is merged, the issue is closed by itself.',
    },
  ];
}

/** The last hint of all: where the first run is played again. */
export function lastHint(): TourStep {
  return {
    target: '.about-first-run',
    route: '#/settings/about',
    title: 'Settings plays it again',
    text: 'Settings changes how an agent is started and adds agents of your own. Here, under About, the setup and these hints can be opened again.',
    note: 'At any hint, Esc or “Skip the tour” ends the hints the same way.',
  };
}

/** The words of the card that waits for the first task's first turn. */
export function waitingWords(agent: string): { title: string; text: string } {
  return {
    title: `Waiting for ${agent}’s first turn`,
    text: `${agent} is working in its own copy. The review hints play here once its first turn is over, or it asks you something. Meanwhile the task is yours to look at.`,
  };
}
