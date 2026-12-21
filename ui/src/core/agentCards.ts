import type { Stage } from './stages';
import type { OnLimit, RuleDid } from './store';

/**
 * What the Agents screen says, worked out from what the core and the tasks tell: the windows of a
 * limit an agent told about, which of them stopped it or come close, what each agent is doing,
 * how each task of it stands, and who is left out of the cards. Nothing here is estimated.
 */

/** What an agent last said about its limits, as it said it. */
export type LimitNote = { at: number; info: Record<string, unknown> } | null;

/** One window of a limit: how much of it is used, when it starts again, and what the agent said of it. */
export type Window = { key: string; used: number | null; resetsAt: number | null; status: string | null };

/** The limits an agent last told about, one row per window it has. Agents that tell nothing give none. */
export function windowsOf(limit: LimitNote): Window[] {
  const info = limit?.info;
  if (!info) return [];
  const windows = info.unifiedWindows;
  const read = (key: string, value: Record<string, unknown>): Window => ({
    key,
    used: typeof value.utilization === 'number' ? Math.round(value.utilization * 100) : null,
    // Agents give the moment in seconds.
    resetsAt: typeof value.resetsAt === 'number' ? value.resetsAt * 1000 : null,
    status: typeof value.status === 'string' ? value.status : null,
  });
  if (windows && typeof windows === 'object') {
    return Object.entries(windows as Record<string, Record<string, unknown>>).map(([key, value]) => read(key, value));
  }
  return typeof info.rateLimitType === 'string' ? [read(info.rateLimitType, info)] : [];
}

/** How a limit's window is called in plain words. */
export function windowName(key: string): string {
  switch (key) {
    case 'five_hour':
      return '5-hour window';
    case 'seven_day':
      return 'This week';
    case 'seven_day_opus':
    case 'seven_day_sonnet':
      return `This week, ${key.split('_').pop()}`;
    default:
      return key.replace(/_/g, ' ');
  }
}

/** A window inside a sentence: "its 5-hour limit", "this week's Opus limit". */
export function windowPhrase(key: string): string {
  switch (key) {
    case 'five_hour':
      return 'its 5-hour limit';
    case 'seven_day':
      return "this week's limit";
    case 'seven_day_opus':
      return "this week's Opus limit";
    case 'seven_day_sonnet':
      return "this week's Sonnet limit";
    default:
      return `its ${key.replace(/_/g, ' ')} limit`;
  }
}

/** True once the moment a window starts again is past: what the agent said of it is over. */
const isOver = (window: Window, now: number) => window.resetsAt !== null && window.resetsAt <= now;

/** The agent was refused in this window and it has not started again: it can do no more there for now. */
export function isRefused(window: Window, now: number): boolean {
  if (window.status === null || window.status === 'allowed' || window.status === 'allowed_warning') return false;
  return !isOver(window, now);
}

/** How much of a window is used from which on it is worth a word at the top of the screen. */
export const NEAR = 80;

/** The agent warned about this window, or most of it is used, and it is still current. */
export function isNear(window: Window, now: number): boolean {
  if (isRefused(window, now) || isOver(window, now)) return false;
  return window.status === 'allowed_warning' || (window.used !== null && window.used >= NEAR);
}

/** The moment a window starts again, short, as on a card: "18:40", "Mon 09:00", "12 Jan 09:00". */
export function resetShort(at: number, now: number): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const days = daysFrom(now, at);
  if (days === 0) return time;
  if (days > 0 && days < 7) return `${date.toLocaleString('en-US', { weekday: 'short' })} ${time}`;
  return `${date.getDate()} ${date.toLocaleString('en-US', { month: 'short' })} ${time}`;
}

/** The moment a window starts again, in a sentence: "at 18:40", "tomorrow at 09:00", "on Monday at 09:00". */
export function resetWords(at: number, now: number): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const days = daysFrom(now, at);
  if (days === 0) return `at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days > 1 && days < 7) return `on ${date.toLocaleString('en-US', { weekday: 'long' })} at ${time}`;
  return `on ${date.getDate()} ${date.toLocaleString('en-US', { month: 'long' })} at ${time}`;
}

/** How many days after the day of `from` the day of `to` is, on this computer's calendar. */
function daysFrom(from: number, to: number): number {
  const start = (at: number) => {
    const day = new Date(at);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  };
  return Math.round((start(to) - start(from)) / 86_400_000);
}

/** What is said at the top of the screen: the news in bold, and when it ends after it. */
export type Said = { said: string; when: string };

const whenItResets = (window: Window, now: number) =>
  window.resetsAt === null ? '' : `It resets ${resetWords(window.resetsAt, now)}.`;

/** "Claude has used 84% of this week's Opus limit." "It resets on Monday at 09:00." */
export function nearWords(name: string, window: Window, now: number): Said {
  const said =
    window.used !== null
      ? `${name} has used ${window.used}% of ${windowPhrase(window.key)}.`
      : `${name} is close to ${windowPhrase(window.key)}.`;
  return { said, when: whenItResets(window, now) };
}

/** "Claude hit its 5-hour limit." "It resets at 18:40." for a limit that stopped no task here. */
export function refusedWords(name: string, window: Window, now: number): Said {
  return { said: `${name} hit ${windowPhrase(window.key)}.`, when: whenItResets(window, now) };
}

/** The decision about the tasks an agent's limit stopped, in words: what happened, and when it ends. */
export function stoppedWords(
  name: string,
  tasks: readonly { title: string }[],
  resetsAt: number | null,
  now: number,
): Said {
  const said =
    tasks.length === 1
      ? `${name} hit its limit and stopped “${tasks[0]!.title}”.`
      : `${name} hit its limit; ${tasks.length} tasks stopped.`;
  const when = resetsAt === null ? 'It did not say when the limit resets.' : `It resets ${resetWords(resetsAt, now)}.`;
  return { said, when };
}

/** The press that hands the stopped tasks to another agent: "Continue it with Codex", "… both …", "… all 3 …". */
export function continueWords(count: number, to: string): string {
  if (count === 1) return `Continue it with ${to}`;
  if (count === 2) return `Continue both with ${to}`;
  return `Continue all ${count} with ${to}`;
}

/** What the new agent is told with the task, so it picks the work up where it stopped. The core says the same. */
export const GO_ON =
  'Go on with this task where it stopped. The agent before you hit its usage limit before it finished.';

/** The tasks that wait, by the agent's rule, for its limit to reset, in words: "… waits for the reset." "It goes on by itself at 18:41." */
export function waitingWords(name: string, tasks: readonly { title: string; resetsAt: number }[], now: number): Said {
  const said =
    tasks.length === 1
      ? `${name} hit its limit; “${tasks[0]!.title}” waits for the reset.`
      : `${name} hit its limit; ${tasks.length} tasks wait for the reset.`;
  const times = tasks.map((task) => task.resetsAt);
  const first = Math.min(...times);
  const when = resetWords(first, now);
  if (tasks.length === 1) return { said, when: `It goes on by itself ${when}.` };
  const together = times.every((at) => Math.floor(at / 60_000) === Math.floor(first / 60_000));
  return { said, when: `They go on by themselves ${together ? when : `from ${when.replace(/^at /, '')}`}.` };
}

/** The value of the box that picks an agent's rule for its limit: "ask", "wait" or "switch:codex". */
export function ruleValue(rule: OnLimit | undefined): string {
  if (!rule || rule.then === 'ask') return 'ask';
  return rule.then === 'wait' ? 'wait' : `switch:${rule.to ?? ''}`;
}

/** The rule a value of that box stands for. */
export function ruleOf(value: string): OnLimit {
  if (value.startsWith('switch:')) return { then: 'switch', to: value.slice('switch:'.length) };
  return { then: value === 'wait' ? 'wait' : 'ask', to: null };
}

/** What an agent's rule for its limit does, in a line under the box. */
export function ruleWords(rule: OnLimit | undefined, toName: string | null): string {
  if (!rule || rule.then === 'ask') return 'You are asked on top of this screen.';
  if (rule.then === 'wait') return 'Its task waits for the limit to reset, then goes on with it by itself.';
  return `Its task goes to ${toName ?? rule.to} at once, and ${toName ?? rule.to} goes on with it.`;
}

/** One thing a rule did, in a line on its agent's card: "Handed “Rate limiter” to Codex". */
export function didWords(did: RuleDid, now: number): string {
  const task = `“${did.title}”`;
  switch (did.act) {
    case 'handed':
      return `Handed ${task} to ${did.toName ?? did.to}`;
    case 'waits':
      return did.resetsAt === null
        ? `Put ${task} off until the reset`
        : `Put ${task} off until the reset ${resetWords(did.resetsAt, now)}`;
    case 'went_on':
      return `Went on with ${task} after the reset`;
    case 'failed':
      return did.to
        ? `Could not hand ${task} to ${did.toName ?? did.to}: ${did.why ?? 'it failed'}`
        : `Could not go on with ${task} by itself: ${did.why ?? 'it failed'}`;
  }
}

/** How one task of an agent stands, in a word or three, with its mark and tone. */
export type TaskStatus = {
  words: string;
  tone: 'accent' | 'red' | 'blue' | 'green' | 'quiet';
  mark: 'dot' | 'ring' | 'cross' | 'check' | 'square' | 'pencil' | 'stop';
};

/**
 * A task's status on its agent's card. A task its agent's limit stopped says so before anything
 * else, and whether it waits for the reset by the agent's rule; then the stage: a question, failed
 * checks, the user's turn, at work, and so on.
 */
export function taskStatus(
  stage: Stage,
  facts: { asks: boolean; checksFailed: boolean; jobsWait: boolean; stopped: boolean; waiting?: boolean },
): TaskStatus {
  if (facts.waiting) return { words: 'Waits for the reset', tone: 'accent', mark: 'stop' };
  if (facts.stopped) return { words: 'Stopped at its limit', tone: 'red', mark: 'stop' };
  switch (stage) {
    case 'needs':
      if (facts.asks) return { words: 'Asks you', tone: 'accent', mark: 'dot' };
      if (facts.jobsWait) return { words: 'Jobs wait for you', tone: 'accent', mark: 'ring' };
      if (facts.checksFailed) return { words: 'Checks failed', tone: 'red', mark: 'cross' };
      return { words: 'Needs you', tone: 'accent', mark: 'dot' };
    case 'turn':
      return { words: 'Your turn', tone: 'accent', mark: 'ring' };
    case 'running':
      return { words: 'Working', tone: 'blue', mark: 'dot' };
    case 'checks':
      return { words: 'Checks running', tone: 'quiet', mark: 'ring' };
    case 'ready':
      return { words: 'Ready to merge', tone: 'green', mark: 'check' };
    case 'merged':
      return { words: 'Merged', tone: 'quiet', mark: 'square' };
    case 'hand':
      return { words: 'By hand', tone: 'quiet', mark: 'pencil' };
  }
}

/** What a task waits for, said after its name: "waits for your next message". */
function waitsFor(status: TaskStatus): string {
  switch (status.words) {
    case 'Stopped at its limit':
      return 'stopped at the limit';
    case 'Waits for the reset':
      return 'waits for the limit to reset';
    case 'Asks you':
      return 'waits for your answer';
    case 'Jobs wait for you':
      return 'has jobs that wait for you';
    case 'Checks failed':
      return 'has failed checks';
    case 'Needs you':
      return 'needs you';
    case 'Your turn':
      return 'waits for your next message';
    case 'Checks running':
      return 'waits for its checks';
    case 'Ready to merge':
      return 'is ready to merge';
    case 'Merged':
      return 'is merged';
    case 'By hand':
      return 'is worked on by hand';
    default:
      return status.words.toLowerCase();
  }
}

/**
 * What an agent at work on nothing says under "Now": "Nothing. 2 tasks wait on others." and what each
 * waits for, "Rate limiter waits for your answer; Update Node waits for its checks". The first two are
 * named, the rest counted. Tasks its limit stopped are said first.
 */
export function idleWords(tasks: readonly { title: string; status: TaskStatus }[]): Said {
  if (tasks.length === 0) return { said: 'Nothing', when: '' };
  const stopped = tasks.filter((task) => task.status.mark === 'stop').length;
  const said =
    stopped > 0
      ? `Nothing. Its limit stopped ${stopped === 1 ? 'a task' : `${stopped} tasks`}.`
      : `Nothing. ${tasks.length === 1 ? 'One task waits' : `${tasks.length} tasks wait`} on others.`;
  const named = tasks.slice(0, 2).map((task) => `${task.title} ${waitsFor(task.status)}`);
  const rest = tasks.length - named.length;
  return { said, when: `${named.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.` };
}

/** "Won 2 of 3 races", or nothing for an agent that never ran in a decided race. */
export function racesWords(run: number, won: number): string | null {
  if (run === 0) return null;
  return run === 1
    ? won === 1
      ? 'Won the one race it ran'
      : 'Lost the one race it ran'
    : `Won ${won} of ${run} races`;
}

/** "Claude", "Claude and Codex", "Claude, Codex and Gemini". */
export function names(list: readonly string[]): string {
  if (list.length <= 1) return list.join('');
  return `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}

/** The least of an agent the screen needs to tell whether it gets a card. */
export type Listed = {
  name: string;
  available: boolean;
  note: string | null;
  spendsTokens: boolean;
  tasks: number;
  total: number;
  racesRun?: number;
};

/**
 * An agent gets a card when there is something to say of it: it is installed and spends money, or it
 * has tasks, has spent something or ran in a race. The others are named in one line under the cards:
 * the free ones with nothing to do, and the ones that are not installed, with why.
 */
export function hasCard(agent: Listed): boolean {
  return agent.available && (agent.spendsTokens || agent.tasks > 0 || agent.total > 0 || (agent.racesRun ?? 0) > 0);
}

/** "Also set up: Practice agent, which costs nothing; Claude and Codex, which are not installed. Needs Node.js: …" */
export function alsoSetUp(agents: readonly Listed[]): string | null {
  const left = agents.filter((agent) => !hasCard(agent));
  if (left.length === 0) return null;
  const free = left.filter((agent) => agent.available).map((agent) => agent.name);
  const missing = left.filter((agent) => !agent.available);
  const parts: string[] = [];
  if (free.length > 0) parts.push(`${names(free)}, which ${free.length === 1 ? 'costs' : 'cost'} nothing`);
  // Agents that are missing for the same reason are named together, with the reason once.
  const notes = [...new Set(missing.map((agent) => agent.note ?? ''))];
  const reasons: string[] = [];
  for (const note of notes) {
    const these = missing.filter((agent) => (agent.note ?? '') === note).map((agent) => agent.name);
    parts.push(`${names(these)}, which ${these.length === 1 ? 'is' : 'are'} not installed`);
    if (note) reasons.push(notes.length === 1 ? note : `${names(these)}: ${note}`);
  }
  const reason = reasons.map((one) => (/[.!?]$/.test(one) ? one : `${one}.`)).join(' ');
  return `Also set up: ${parts.join('; ')}.${reason ? ` ${reason}` : ''}`;
}
