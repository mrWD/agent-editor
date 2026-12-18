import type { Automation, AutomationRun, AutomationThen, AutomationWhen } from './store';

/**
 * The words of the Automations screen: what sets a rule off, what it does, the sentence its form
 * reads as, and what it did lately. Kept apart from the screen so they can be tested.
 */

export type Trigger = AutomationWhen['kind'];

/** The triggers a rule of the user's can have, in the order the form offers them. */
export const TRIGGERS: { kind: Trigger; words: string }[] = [
  { kind: 'daily', words: 'Every day at a time' },
  { kind: 'weekdays', words: 'Every weekday at a time' },
  { kind: 'issueLabeled', words: 'A new issue has a label' },
  { kind: 'requestOpened', words: 'A merge request opens' },
  { kind: 'merged', words: 'A merge request is merged' },
];

/** Whether a trigger starts a task with an agent (the clock and new issues) or acts on a task's request. */
export const startsTask = (kind: Trigger) => kind === 'daily' || kind === 'weekdays' || kind === 'issueLabeled';
/** Whether a rule goes by the clock, and so can be run now and has a next time. */
export const byClock = (when: AutomationWhen) => when.kind === 'daily' || when.kind === 'weekdays';

/** What sets an automation off, as the sentence that starts its row. */
export function whenWords(when: AutomationWhen): string {
  switch (when.kind) {
    case 'merged':
      return 'When a merge request is merged';
    case 'requestOpened':
      return 'When a merge request opens';
    case 'daily':
      return `Every day at ${when.at}`;
    case 'weekdays':
      return `Every weekday at ${when.at}`;
    case 'issueLabeled':
      return `When a new issue has the label ${when.label}`;
  }
}

/** What an automation does, as the rest of its row's sentence, after a comma. */
export function thenWords(when: AutomationWhen, then: AutomationThen, agentName: (id: string) => string): string {
  switch (then.kind) {
    case 'cleanUp':
      return 'archive the task and delete its working copy and branch';
    case 'runChecks':
      return then.which === 'e2e' ? 'start the end-to-end tests of the task' : 'run the checks of the task';
    case 'startTask':
      return when.kind === 'issueLabeled'
        ? `start a task on it with ${agentName(then.agentId)}`
        : `start a task with ${agentName(then.agentId)}`;
  }
}

/** A rule as its form holds it while it is typed. */
export type Draft = {
  name: string;
  trigger: Trigger;
  at: string;
  label: string;
  agentId: string;
  text: string;
  which: 'all' | 'e2e';
  projects: string[];
};

/** The form of a rule: empty for a new one, else filled from what the core keeps. */
export function draftOf(automation: Automation | null, agentId: string): Draft {
  const draft: Draft = {
    name: '',
    trigger: 'daily',
    at: '03:00',
    label: 'bug',
    agentId,
    text: '',
    which: 'all',
    projects: [],
  };
  if (!automation) return draft;
  const { when, then } = automation;
  draft.name = automation.name;
  draft.trigger = when.kind;
  draft.projects = [...automation.projects];
  if (when.kind === 'daily' || when.kind === 'weekdays') draft.at = when.at;
  if (when.kind === 'issueLabeled') draft.label = when.label;
  if (then.kind === 'startTask') {
    draft.agentId = then.agentId;
    draft.text = then.text;
  }
  if (then.kind === 'runChecks') draft.which = then.which;
  return draft;
}

/** What the core is sent to keep a rule. */
export function savedOf(draft: Draft): {
  name: string;
  when: AutomationWhen;
  then: AutomationThen;
  projects: string[];
} {
  const when: AutomationWhen =
    draft.trigger === 'daily' || draft.trigger === 'weekdays'
      ? { kind: draft.trigger, at: draft.at }
      : draft.trigger === 'issueLabeled'
        ? { kind: 'issueLabeled', label: draft.label.trim() }
        : { kind: draft.trigger };
  const then: AutomationThen = startsTask(draft.trigger)
    ? { kind: 'startTask', agentId: draft.agentId, text: draft.text.trim() }
    : { kind: 'runChecks', which: draft.which };
  return { name: draft.name.trim(), when, then, projects: [...draft.projects].sort() };
}

/** Whether a form says something other than the rule it was filled from. */
export function changed(draft: Draft, automation: Automation, agentId: string): boolean {
  return JSON.stringify(savedOf(draft)) !== JSON.stringify(savedOf(draftOf(automation, agentId)));
}

/** "a", "a and b", "a, b and c". */
export function listWords(items: string[]): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * The whole rule as one sentence, as the foot of its form reads it: "Every weekday at 09:00,
 * Claude starts a task in each project." `then` is given for a built-in rule, whose deed the form
 * cannot hold.
 */
export function readsWords(
  draft: Draft,
  names: { agent: (id: string) => string; project: (id: string) => string },
  then?: AutomationThen,
): string {
  const projects = draft.projects.map(names.project);
  const where = projects.length === 0 ? '' : ` in ${listWords(projects)}`;
  const agent = names.agent(draft.agentId);
  const label = draft.label.trim() || '…';
  switch (draft.trigger) {
    case 'daily':
    case 'weekdays': {
      const each =
        projects.length === 0
          ? 'in each project'
          : projects.length === 1
            ? `in ${projects[0]}`
            : `in each of ${listWords(projects)}`;
      return `${draft.trigger === 'daily' ? 'Every day' : 'Every weekday'} at ${draft.at || '…'}, ${agent} starts a task ${each}.`;
    }
    case 'issueLabeled':
      return `When a new issue${where} has the label ${label}, ${agent} starts a task on it.`;
    case 'requestOpened':
    case 'merged': {
      const opened = draft.trigger === 'requestOpened' ? 'opens' : 'is merged';
      if (then?.kind === 'cleanUp') {
        return `When a merge request ${opened}${where}, its task is archived and its working copy and branch deleted, unless files there are not committed.`;
      }
      const which = then?.kind === 'runChecks' ? then.which : draft.which;
      const does = which === 'e2e' ? 'the end-to-end tests of its task start' : 'the checks of its task run';
      return `When a merge request ${opened}${where}, ${does}.`;
    }
  }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** The most runs the core keeps of one automation (`RUNS_KEPT_MAX` in `automations.rs`). */
export const AUTOMATION_RUNS_KEPT = 200;

/** The runs of the last seven days, and how many of them were held back or failed. */
export function lately(runs: AutomationRun[], now: number) {
  const recent = runs.filter((run) => run.at >= now - WEEK_MS);
  return {
    count: recent.length,
    heldBack: recent.filter((run) => run.outcome === 'heldBack').length,
    failed: recent.filter((run) => run.outcome === 'failed').length,
    // The core keeps at most so many: when all it kept are of this week, there may have been more.
    full: runs.length >= AUTOMATION_RUNS_KEPT && recent.length === runs.length,
  };
}

/** What an automation did lately, in a few words: "never ran", "3 runs in 7 days, 1 held back", "last ran 12 days ago". */
export function runsWords(automation: Automation, now: number, ago: (at: number) => string): string {
  const { count, heldBack, failed, full } = lately(automation.runs, now);
  if (count > 0) {
    const runs = `${full ? `${count} or more` : count} ${count === 1 ? 'run' : 'runs'} in 7 days`;
    const how = [heldBack ? `${heldBack} held back` : '', failed ? `${failed} failed` : ''].filter(Boolean);
    return [runs, ...how].join(', ');
  }
  const last = automation.runs[0]?.at ?? automation.lastRun;
  return last === null || last === undefined ? 'never ran' : `last ran ${ago(last)}`;
}

/**
 * When a rule that goes by the clock runs next, on this computer's clock: "due now", "today at
 * 03:00", "tomorrow at 03:00", "Monday at 09:00", "24 Dec at 09:00".
 */
export function nextWords(at: number, now: number): string {
  if (at <= now + 60_000) return 'due now';
  const date = new Date(at);
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(date) - startOf(new Date(now))) / 86_400_000);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days < 7) return `${date.toLocaleString('en-US', { weekday: 'long' })} at ${time}`;
  return `${date.getDate()} ${date.toLocaleString('en-US', { month: 'short' })} at ${time}`;
}

/** The word of how a run went. */
export const OUTCOME_WORDS: Record<AutomationRun['outcome'], string> = {
  done: 'Done',
  heldBack: 'Held back',
  failed: 'Failed',
};
