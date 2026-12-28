import { describe, expect, it } from 'vitest';
import {
  agentFrom,
  agentsHave,
  firstTurnOver,
  issuesHints,
  lastHint,
  offersFor,
  partOf,
  PRESETS,
  PROGRAMS_WANTED,
  projectHave,
  reviewHints,
  servicesHave,
  setupCount,
  tasksHints,
  tookWords,
  type Found,
  type Glance,
} from './onboarding';
import type { AgentDef, Integrations, TaskInfo } from './store';

/** A computer with nothing on it: none of the programs a ready-made agent may need. */
const nothing: Found = Object.fromEntries(PROGRAMS_WANTED.map((name) => [name, null]));
const preset = (id: string) => PRESETS.find((one) => one.id === id)!;
const ids = (offers: { preset: { id: string; group: string } }[], group: string) =>
  offers.filter((offer) => offer.preset.group === group).map((offer) => offer.preset.id);

const agent = (id: string, more: Partial<AgentDef> = {}): AgentDef => ({
  id,
  name: id,
  short: id.slice(0, 2),
  vendor: 'Someone',
  available: true,
  note: null,
  spendsTokens: true,
  speaks: 'acp',
  ...more,
});

describe('the ready-made agents of the first run', () => {
  it('offers a program of its own only when that program is on this computer', () => {
    const none = offersFor(nothing);
    expect(ids(none, 'terminal')).toEqual([]);
    // Without Node the ones npx fetches are still listed, with what they miss; the ones with a program of their own are not.
    expect(ids(none, 'protocol')).toContain('qwen-code-protocol');
    expect(ids(none, 'protocol')).not.toContain('cursor-protocol');
    expect(none.every((offer) => !offer.ready && offer.missing?.includes('npx'))).toBe(true);

    const some = offersFor({
      ...nothing,
      'cursor-agent': '/usr/local/bin/cursor-agent',
      agy: '/opt/agy',
      aider: '/opt/aider',
    });
    expect(ids(some, 'terminal')).toEqual(['cursor-agent-terminal', 'agy-terminal', 'aider-terminal']);
    // Cursor speaks the protocol with the same program, so it is offered both ways.
    expect(ids(some, 'protocol')).toContain('cursor-protocol');
    expect(some.find((offer) => offer.preset.id === 'cursor-protocol')).toMatchObject({
      ready: true,
      program: 'cursor-agent',
    });
  });

  it('uses whichever of a program’s names is on this computer', () => {
    const offers = offersFor({ ...nothing, 'kimi-code': '/opt/kimi-code', cbc: '/opt/cbc' });
    const kimi = offers.find((offer) => offer.preset.id === 'kimi-terminal')!;
    expect(kimi.program).toBe('kimi-code');
    const made = agentFrom(kimi.preset, {}, kimi.program!);
    expect('agent' in made && made.agent).toMatchObject({
      name: 'Kimi Code (terminal)',
      program: 'kimi-code',
      terminal: true,
    });
  });

  it('knows the agents people use, from the West and from China', () => {
    const titles = PRESETS.map((one) => one.title);
    for (const title of [
      'Codex in a terminal',
      'Cursor in a terminal',
      'Antigravity in a terminal',
      'Qwen Code in a terminal',
      'Trae in a terminal',
      'Cursor',
      'GitHub Copilot',
      'Qwen Code',
      'Kimi Code',
      'CodeBuddy Code',
      'MiniMax Code',
      'DeepSeek models',
      'GLM models',
      'OpenRouter models',
    ]) {
      expect(titles, title).toContain(title);
    }
    // The core is asked for every program any of them may be started with, each once.
    expect(PROGRAMS_WANTED).toEqual([...new Set(PROGRAMS_WANTED)]);
    for (const name of ['npx', 'codex', 'cursor-agent', 'agy', 'qwen', 'kimi', 'traecli', 'opencode']) {
      expect(PROGRAMS_WANTED, name).toContain(name);
    }
  });

  it('says what an agent with a key misses when Node is not there, and lets it be added when it is', () => {
    const without = offersFor(nothing).find((offer) => offer.preset.id === 'claude-key')!;
    expect(without.ready).toBe(false);
    expect(without.missing).toContain('npx');
    const withNode = offersFor({ ...nothing, npx: '/usr/bin/npx' }).find((offer) => offer.preset.id === 'claude-key')!;
    expect(withNode).toMatchObject({ ready: true, missing: null, program: 'npx' });
  });

  it('gives a key to its agent through the environment and to nothing else', () => {
    const made = agentFrom(preset('claude-key'), { key: '  sk-ant-123  ' });
    expect(made).toEqual({
      agent: {
        name: 'Claude (API key)',
        short: 'Ca',
        program: 'npx',
        args: ['-y', '@agentclientprotocol/claude-agent-acp'],
        env: [['ANTHROPIC_API_KEY', 'sk-ant-123']],
        terminal: false,
      },
    });
    expect(agentFrom(preset('codex-key'), {})).toEqual({ problem: 'Fill in: OpenAI API key' });
  });

  it('starts an agent that speaks the protocol as the registry says', () => {
    const cursor = agentFrom(preset('cursor-protocol'), {}, 'cursor-agent');
    expect('agent' in cursor && cursor.agent).toEqual({
      name: 'Cursor',
      short: 'Cu',
      program: 'cursor-agent',
      args: ['acp'],
      env: [],
      terminal: false,
    });
    const qwen = agentFrom(preset('qwen-code-protocol'), {});
    expect('agent' in qwen && qwen.agent).toMatchObject({
      program: 'npx',
      args: ['-y', '@qwen-code/qwen-code', '--acp', '--experimental-skills'],
    });
    const droid = agentFrom(preset('factory-droid-protocol'), {});
    expect('agent' in droid && droid.agent.args).toEqual(['-y', 'droid', 'exec', '--output-format', 'acp-daemon']);
  });

  it('points Claude’s agent at another maker’s server, with the key and the model as that maker names them', () => {
    const made = agentFrom(preset('deepseek-model'), { key: 'sk-ds', model: 'deepseek-chat' });
    if (!('agent' in made)) throw new Error('it is made');
    expect(made.agent).toMatchObject({ name: 'DeepSeek (deepseek-chat)', program: 'npx', terminal: false });
    expect(made.agent.args).toEqual(['-y', '@agentclientprotocol/claude-agent-acp']);
    // The address was left as offered. The agent's own errands go to the same model: the server knows no other.
    expect(made.agent.env).toEqual([
      ['ANTHROPIC_BASE_URL', 'https://api.deepseek.com/anthropic'],
      ['ANTHROPIC_AUTH_TOKEN', 'sk-ds'],
      ['ANTHROPIC_MODEL', 'deepseek-chat'],
      ['ANTHROPIC_SMALL_FAST_MODEL', 'deepseek-chat'],
    ]);
    // Inside China some makers have another address: the field takes it.
    const inChina = agentFrom(preset('glm-model'), {
      key: 'k',
      model: 'glm-4.6',
      address: 'https://open.bigmodel.cn/api/anthropic',
    });
    expect('agent' in inChina && inChina.agent.env[0]).toEqual([
      'ANTHROPIC_BASE_URL',
      'https://open.bigmodel.cn/api/anthropic',
    ]);
    const router = agentFrom(preset('openrouter-model'), { key: 'sk-or', model: 'z-ai/glm-4.6' });
    expect('agent' in router && router.agent.env).toContainEqual(['ANTHROPIC_API_KEY', '']);
    expect(agentFrom(preset('kimi-model'), { key: 'k' })).toEqual({
      problem: 'Fill in: Model, as the service names it',
    });
  });

  it('points Claude’s agent at a server of the user’s own for a local model', () => {
    const made = agentFrom(preset('local'), { model: 'qwen3-coder' });
    if (!('agent' in made)) throw new Error('it is made');
    // The address was left as offered, and no key was given: the server still gets something.
    expect(made.agent.env).toEqual([
      ['ANTHROPIC_BASE_URL', 'http://localhost:11434'],
      ['ANTHROPIC_AUTH_TOKEN', 'local'],
      ['ANTHROPIC_MODEL', 'qwen3-coder'],
      ['ANTHROPIC_SMALL_FAST_MODEL', 'qwen3-coder'],
    ]);
    expect(made.agent.name).toBe('Local model (qwen3-coder)');
    expect(agentFrom(preset('local'), { address: 'http://box:8080' })).toEqual({
      problem: 'Fill in: Model, as the server names it',
    });
    // The name of an agent is forty characters at most.
    const long = agentFrom(preset('local'), { model: 'a-very-long-name-of-a-model-with-a-quantisation-tag' });
    expect('agent' in long && long.agent.name.length).toBe(40);
  });

  it('starts a program in a terminal with the first message where the program takes one', () => {
    expect(agentFrom(preset('claude-terminal'), {}, 'claude')).toEqual({
      agent: {
        name: 'Claude Code (terminal)',
        short: 'Cc',
        program: 'claude',
        args: ['{message}'],
        env: [],
        terminal: true,
      },
    });
    const args = (id: string) => {
      const made = agentFrom(preset(id), {});
      return 'agent' in made ? made.agent.args : null;
    };
    expect(args('gemini-terminal')).toEqual(['{message}']);
    expect(args('agy-terminal')).toEqual(['-i', '{message}']);
    expect(args('opencode-terminal')).toEqual(['--prompt', '{message}']);
    expect(args('traecli-terminal')).toEqual(['--', '{message}']);
    expect(args('kiro-cli-terminal')).toEqual(['chat', '--tui']);
    // Where the way in is not known for sure, the message is typed.
    expect(args('aider-terminal')).toEqual([]);
  });

  it('gives every ready-made agent an id and a name of its own, and a mark of one or two letters', () => {
    expect(new Set(PRESETS.map((one) => one.id)).size).toBe(PRESETS.length);
    const made = PRESETS.map((one) => {
      const typed = Object.fromEntries(one.asks.map((ask) => [ask.id, 'x']));
      const built = agentFrom(one, typed);
      if (!('agent' in built)) throw new Error(`${one.id} is made`);
      return built.agent;
    });
    // The core refuses two agents of one name, so each of these has its own.
    expect(new Set(made.map((one) => one.name)).size).toBe(made.length);
    for (const one of made) {
      expect(one.name.length, one.name).toBeLessThanOrEqual(40);
      expect(one.short, one.name).toMatch(/^[A-Za-z0-9]{1,2}$/);
    }
  });
});

describe('what you have now', () => {
  it('says the practice agent is all there is, and what it is good for', () => {
    const lines = agentsHave([agent('mock', { spendsTokens: false }), agent('claude', { available: false })]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('practice agent');
  });

  it('tells agents that speak the protocol from those in a terminal, and what two or more allow', () => {
    const one = agentsHave([agent('Claude')]);
    expect(one[0]).toContain('Claude: installed here. Once it is signed in');
    expect(one.at(-1)).toContain('One agent');
    const two = agentsHave([
      agent('Claude'),
      agent('Liner', { speaks: 'terminal' }),
      agent('Gone', { available: false }),
    ]);
    expect(two[1]).toBe('Liner: it runs in a terminal inside the task, and what you write is typed into it.');
    expect(two.at(-1)).toContain('2 agents to choose from');
    expect(two.join(' ')).not.toContain('Gone');
  });

  it('names what each connected service gives, and says so when none is connected', () => {
    const off = { installed: true, signedIn: false, hint: null };
    const on = { installed: true, signedIn: true, hint: null };
    const none: Integrations = {
      github: off,
      gitlab: off,
      linear: { hasKey: false },
      jira: { connected: false, url: null },
      bitbucket: { connected: false, url: null, name: null },
      docker: off,
    };
    expect(servicesHave(none)).toHaveLength(1);
    expect(servicesHave(none)[0]).toContain('Nothing is connected yet');
    const all: Integrations = {
      github: on,
      gitlab: off,
      linear: { hasKey: true },
      jira: { connected: true, url: 'https://acme.atlassian.net' },
      bitbucket: { connected: true, url: 'https://bitbucket.org', name: 'Ann Lee' },
      docker: on,
    };
    const lines = servicesHave(all);
    expect(lines.map((line) => line.split(':')[0])).toEqual(['GitHub', 'Bitbucket', 'Linear', 'Jira', 'Docker']);
  });

  it('reads a project by what its folder holds', () => {
    const seen: Glance = {
      name: 'shop',
      path: '/code/shop',
      git: true,
      host: 'GitHub',
      server: 'github.com',
      repository: 'mrx/shop',
      scripts: ['dev'],
      compose: true,
      checks: ['Lint is clean', 'Unit tests pass'],
    };
    const lines = projectHave(seen);
    expect(lines[0]).toContain('every task gets a working copy and a branch of its own');
    expect(lines[1]).toBe('Its code lives on GitHub (mrx/shop): issues and merge requests come from there.');
    expect(lines[2]).toBe('The Run tab starts "dev", the services of its compose file.');
    expect(lines[3]).toContain('2 checks of its own (Lint is clean, Unit tests pass)');
    const plain = projectHave({
      ...seen,
      git: false,
      host: null,
      repository: null,
      scripts: [],
      compose: false,
      checks: [],
    });
    expect(plain).toHaveLength(1);
    expect(plain[0]).toContain('plain folder');
  });
});

const shop: Glance = {
  name: 'shop',
  path: '/code/shop',
  git: true,
  host: 'GitLab',
  server: 'gitlab.com',
  repository: 'mrx/shop',
  scripts: ['dev'],
  compose: false,
  checks: ['Lint is clean', 'Unit tests pass'],
};
const titles = (steps: { title: string }[]) => steps.map((step) => step.title);

describe('the order of the first run', () => {
  it('counts the dialogs of the setup: agents, then code, then the tracker', () => {
    expect(['agents', 'code', 'tracker'].map((stage) => setupCount(stage as 'agents'))).toEqual([
      'Set up · 1 of 3',
      'Set up · 2 of 3',
      'Set up · 3 of 3',
    ]);
  });

  it('puts every stage in a part of the tour: agents and code open Tasks, the tracker opens Issues', () => {
    expect((['agents', 'code', 'tasks', 'review', 'tracker', 'issues'] as const).map(partOf)).toEqual([
      'Tasks',
      'Tasks',
      'Tasks',
      'Review',
      'Issues',
      'Issues',
    ]);
  });

  it('takes the first turn to be over when the agent ended a turn or asks the user, not while it works', () => {
    const info = (more: Partial<TaskInfo>): TaskInfo => ({
      id: 't1',
      projectId: 'p1',
      title: 'A task',
      agentId: 'claude',
      cwd: '/tmp',
      branch: null,
      createdAt: 0,
      seenSeq: -1,
      state: 'running',
      ...more,
    });
    expect(firstTurnOver({ info: info({}) })).toBe(false);
    // Just started: idle before its first turn begins, with no turn over yet.
    expect(firstTurnOver({ info: info({ state: 'idle' }), turnsOver: 0 })).toBe(false);
    expect(firstTurnOver({ info: info({ state: 'idle' }), turnsOver: 1 })).toBe(true);
    expect(firstTurnOver({ info: info({ state: 'waiting_permission' }) })).toBe(true);
    // Once over it stays over, whatever the agent does next.
    expect(firstTurnOver({ info: info({ state: 'running' }), turnsOver: 1 })).toBe(true);
    // A task done by hand has no agent to wait for.
    expect(firstTurnOver({ info: info({ agentId: 'hand', state: 'idle' }) })).toBe(true);
  });

  it('says how long a turn took in seconds, then in minutes', () => {
    expect(tookWords(800)).toBe('1 second');
    expect(tookWords(40_000)).toBe('40 seconds');
    expect(tookWords(65_000)).toBe('1 minute');
    expect(tookWords(6 * 60_000 + 10_000)).toBe('6 minutes');
  });
});

describe('the hints on Home', () => {
  const two = [agent('claude'), agent('codex'), agent('gemini', { available: false })];

  it('ends with Start, which may be pressed, once there is an agent and a project', () => {
    const steps = tasksHints({ agents: two, projects: 1, glance: shop, budget: '$20.00' });
    expect(titles(steps)).toEqual([
      'Start a task here',
      'A task starts in a project',
      'Every task goes to one agent',
      'Or to several at once',
      'Who is doing what',
      'Start it',
    ]);
    expect(steps.every((step) => step.part === 'Tasks')).toBe(true);
    const start = steps[5]!;
    expect(start).toMatchObject({ target: '.new-task button[type="submit"]', use: true, badge: 'Press it' });
    // The box stays usable around Start, so a task can still be described there.
    expect(start.hole).toBe('.new-task');
    expect(steps[0]!.use).toBe(true);
    expect(steps[3]!.note).toBe('This hint is here because two agents are ready.');
    expect(steps[4]!.note).toBe('The budget is $20.00 a day now; it is changed there.');
    expect(steps[1]!.lines?.[0]).toContain('shop is a git repository');
  });

  it('leaves out what is not there: no race with one agent, no Start without a project, nothing with neither', () => {
    const one = tasksHints({ agents: [agent('claude')], projects: 0, glance: null, budget: null });
    expect(titles(one)).toEqual(['Start a task here', 'Every task goes to one agent', 'Who is doing what']);
    expect(one[2]!.note).toBe('There is no budget for a day yet; it is set there.');
    const noAgent = tasksHints({ agents: [agent('claude', { available: false })], projects: 2, glance: shop });
    expect(titles(noAgent)).toEqual(['Start a task here', 'A task starts in a project']);
    expect(tasksHints({ agents: [], projects: 0, glance: null })).toEqual([]);
  });
});

describe('the hints in the first task', () => {
  const about = {
    taskId: 't1',
    agent: 'Claude',
    project: 'shop',
    glance: shop,
    changed: 3,
    took: 6 * 60_000,
    waits: true,
  };

  it('go through the conversation, the changes, the checks, a merge and the Projects bar, in the task', () => {
    const steps = reviewHints(about);
    expect(titles(steps)).toEqual([
      'What the agent did, and asks',
      'Read what it changed',
      'Checks before a merge',
      'From a commit to a merge',
      'Every project and its tasks',
    ]);
    expect(steps.map((step) => step.route)).toEqual([
      '#/task/t1/changes',
      '#/task/t1/changes',
      '#/task/t1/checks',
      '#/task/t1/changes',
      undefined,
    ]);
    expect(steps[0]!.note).toBe('This part waited for Claude’s first turn to end, 6 minutes after Start.');
    expect(steps[2]!.text).toContain('shop’s own checks run on the task’s copy: Lint is clean, Unit tests pass.');
    expect(steps[3]!.text).toContain('“Push and open a merge request” sends the branch to GitLab.');
    expect(steps[4]!.note).toBe('The task in shop waits for you: its mark says so.');
  });

  it('say what is not there yet: no changes, no checks of its own, no host, no git', () => {
    const bare = reviewHints({
      ...about,
      changed: 0,
      took: null,
      waits: false,
      glance: { ...shop, host: null, checks: [] },
    });
    expect(bare[0]!.note).toBeUndefined();
    expect(reviewHints({ ...about, took: 40_000, asked: true })[0]!.note).toBe(
      'This part waited until Claude asked you something, 40 seconds after Start.',
    );
    expect(bare[1]!.text).toContain('Nothing is changed yet.');
    expect(bare[2]!.text).toContain('shop has no lint, type or test command of its own yet');
    expect(bare[3]!.text).toContain('With the project on GitHub, GitLab or Bitbucket');
    expect(bare[4]!.note).toBeUndefined();
    const plain = reviewHints({ ...about, glance: { ...shop, git: false } });
    expect(plain[3]!.text).toContain('plain folder, so there is nothing to commit');
    // A task done by hand has no conversation with an agent to point at.
    expect(titles(reviewHints({ ...about, agent: null }))[0]).toBe('Read what it changed');
  });
});

describe('the hints on Issues and the last hint', () => {
  it('name where the issues come from: Linear, Jira, the code hosts, or several of them', () => {
    const both = issuesHints({ trackers: ['Linear'], hosts: ['GitHub'] });
    expect(titles(both)).toEqual([
      'Your issues are in Issues',
      'The issues assigned to you',
      'A task from an issue lives on Home',
    ]);
    expect(both[0]!.text).toBe(
      'The ones assigned to you in Linear, and the open issues of your projects on GitHub. Press Issues here, or Next, to look at them.',
    );
    expect(both[0]!.press).toBe(true);
    const jira = issuesHints({ trackers: ['Jira'], hosts: [] });
    expect(jira[0]!.text).toContain('The ones assigned to you in Jira. ');
    expect(jira[1]!.target).toBe('.issues-connect-line.host-jira, .issues-strip-one.host-jira');
    expect(jira[1]!.text).toContain('Jira is one of the sources here: they are read from it each time');
    expect(jira[2]!.text).toContain('moves the issue on in Jira.');
    const two = issuesHints({ trackers: ['Linear', 'Jira'], hosts: [] });
    expect(two[1]!.text).toContain('Linear and Jira are two of the sources here: they are read each time');
    const hosts = issuesHints({ trackers: [], hosts: ['GitHub', 'GitLab'] });
    expect(hosts[1]!.title).toBe('The issues of your projects');
    expect(hosts[2]!.text).not.toContain('Linear');
    expect(issuesHints({ trackers: [], hosts: [] })).toEqual([]);
  });

  it('ends on Settings › About, in no part, where the setup and its hints are opened again', () => {
    expect(lastHint()).toMatchObject({ route: '#/settings/about', target: '.about-first-run' });
    expect(lastHint().part).toBeUndefined();
  });
});
