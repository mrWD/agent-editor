import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';

/**
 * What a right click offers on the rows of the remaining screens: a check or
 * a line of "Done when", an issue, a finding of Health, an automation. Each
 * item is a button the row or its panel has; the menu saves the way to it.
 */

type Copy = (text: string) => unknown;

/** Why nothing can be started right now, when something else is under way. */
const whileBusy = (busy: boolean): string | undefined => (busy ? 'Wait until what is under way has ended' : undefined);

/**
 * A check of the Checks view: a command of the project, or a line about the site of the task
 * (`site`), which is turned on and off for one task too, and is the task's alone when the task
 * brought it (`site.own`).
 */
export function checkItems(
  check: {
    title: string;
    command: string;
    state: 'none' | 'running' | 'passed' | 'failed';
    on: boolean;
    from: string;
    /** `project` says whether the line is on for the project, which a task may see otherwise. */
    site?: { own: boolean; project?: boolean };
  },
  about: { busy: boolean; canAsk: boolean; agentName: string },
  does: {
    show: () => void;
    run: () => unknown;
    stop: () => unknown;
    send: () => unknown;
    turn: () => unknown;
    /** Turns a line about the site on or off for this task alone. */
    turnHere?: () => unknown;
    remove: () => unknown;
    copy?: Copy;
  },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const items: MenuItem[] = [{ group: 'open', label: 'Show what it printed', run: does.show }];
  items.push(
    check.state === 'running'
      ? { group: 'edit', label: 'Stop', disabled: whileBusy(about.busy), run: does.stop }
      : {
          group: 'edit',
          label: check.state === 'none' ? 'Run' : 'Run again',
          disabled: whileBusy(about.busy),
          run: does.run,
        },
  );
  if (check.site && does.turnHere) {
    items.push({
      group: 'edit',
      label: check.on ? 'Turn off for this task' : 'Turn on for this task',
      disabled: whileBusy(about.busy),
      run: does.turnHere,
    });
  }
  // A line the task brought with it is no check of the project's.
  if (!check.site?.own) {
    items.push({
      group: 'edit',
      label: (check.site?.project ?? check.on) ? 'Turn off for this project' : 'Turn on for this project',
      disabled: whileBusy(about.busy),
      run: does.turn,
    });
  }
  items.push({
    group: 'clipboard',
    label: check.site ? 'Copy the line' : 'Copy the command',
    run: () => copy(check.command),
  });
  if (check.state === 'failed') {
    items.push({
      group: 'agent',
      label: 'Ask agent to fix',
      disabled:
        whileBusy(about.busy) ?? (about.canAsk ? undefined : `${about.agentName} is working. Ask when its turn ends.`),
      run: does.send,
    });
  }
  if (check.from === 'you' || check.site?.own) {
    items.push({ group: 'danger', label: 'Remove', disabled: whileBusy(about.busy), run: does.remove });
  }
  return items;
}

/** A line of "Done when": something no command can check. */
export function doneLineItems(
  line: { text: string; done: boolean; from: string },
  about: { busy: boolean },
  does: { show: () => void; set: (done: boolean) => unknown; remove: () => unknown; copy?: Copy },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const items: MenuItem[] = [
    { group: 'open', label: 'Show it', run: does.show },
    {
      group: 'edit',
      label: line.done ? 'Not done after all' : 'Yes, this is done',
      disabled: whileBusy(about.busy),
      run: () => does.set(!line.done),
    },
    { group: 'clipboard', label: 'Copy the line', run: () => copy(line.text) },
  ];
  if (line.from === 'you') {
    items.push({ group: 'danger', label: 'Remove', disabled: whileBusy(about.busy), run: does.remove });
  }
  return items;
}

/** A finding of the Health screen. */
export function findingItems(
  finding: { title: string; detail: string },
  about: { busy: boolean; agentChosen: boolean },
  does: { fix: () => unknown; ignore: () => unknown; copy?: Copy },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  return [
    { group: 'edit', label: 'Ignore', disabled: whileBusy(about.busy), run: does.ignore },
    { group: 'clipboard', label: 'Copy what is missing', run: () => copy(`${finding.title}\n${finding.detail}`) },
    {
      group: 'create',
      label: 'Start a task that fixes it',
      disabled: whileBusy(about.busy) ?? (about.agentChosen ? undefined : 'Choose an agent first'),
      run: does.fix,
    },
  ];
}

/**
 * An automation. One that came with the editor can be turned off but not removed; one that starts
 * a task by the clock can be run now.
 */
export function automationItems(
  automation: { on: boolean; builtIn: boolean; byClock?: boolean },
  about: { busy: boolean },
  does: { turn: () => unknown; remove: () => unknown; runNow?: () => unknown },
): MenuItem[] {
  const items: MenuItem[] = [];
  if (automation.byClock && does.runNow) {
    items.push({ group: 'create', label: 'Run now', disabled: whileBusy(about.busy), run: does.runNow });
  }
  items.push({
    group: 'edit',
    label: automation.on ? 'Turn off' : 'Turn on',
    disabled: whileBusy(about.busy),
    run: does.turn,
  });
  if (!automation.builtIn) {
    items.push({ group: 'danger', label: 'Remove', disabled: whileBusy(about.busy), run: does.remove });
  }
  return items;
}

/** What is read off the row of an issue: its own words and its own buttons. */
export type IssueRow = {
  key: string;
  title: string;
  url: string;
  /** Presses "read it here". */
  read: () => void;
  /** The row's "Start", when the issue has no task yet. */
  start: { disabled: boolean; press: () => void } | null;
};

/** An issue of the Issues screen. A link to its task, when it has one, has the task's own menu. */
export function issueItems(issue: IssueRow, copy: Copy = copyText): MenuItem[] {
  const items: MenuItem[] = [
    { group: 'open', label: 'Read it here', run: issue.read },
    {
      group: 'open',
      label: 'Open it in the tracker',
      run: () => window.open(issue.url, '_blank', 'noopener,noreferrer'),
    },
  ];
  if (issue.start) {
    const { disabled, press } = issue.start;
    items.push({
      group: 'create',
      label: 'Start a task on it',
      disabled: disabled ? 'Choose an agent and a project first, or wait for the task that is starting' : undefined,
      run: press,
    });
  }
  items.push({ group: 'clipboard', label: 'Copy its key', run: () => copy(issue.key) });
  items.push({ group: 'clipboard', label: 'Copy its title', run: () => copy(issue.title) });
  items.push({ group: 'clipboard', label: 'Copy the link', run: () => copy(issue.url) });
  return items;
}

/**
 * The issue whose row was clicked, read off the row. `null` when the click was on no issue. A row
 * of a tracker's issue says its key and address itself; a row of Sentry's has them in its link.
 */
export function issueRowAt(target: EventTarget | null): IssueRow | null {
  const row = target instanceof Element ? target.closest<HTMLElement>('.issue-row') : null;
  const link = row?.querySelector<HTMLAnchorElement>('a.issue-key');
  const open = row?.querySelector<HTMLButtonElement>('button.issue-open');
  const key = row?.dataset.key ?? link?.textContent?.trim();
  const url = row?.dataset.url ?? link?.href;
  if (!row || !open || !key || url === undefined) return null;
  // The row's own "Start"; in a row of Sentry's, the one button that is neither quiet nor a link.
  const start =
    row.querySelector<HTMLButtonElement>('button.issue-start') ??
    row.querySelector<HTMLButtonElement>(':scope > button.btn.small:not(.ghost)');
  return {
    key,
    title: (open.textContent ?? '').trim(),
    url,
    read: () => open.click(),
    start: start ? { disabled: start.disabled, press: () => start.click() } : null,
  };
}
