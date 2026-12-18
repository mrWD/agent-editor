import { createSignal } from 'solid-js';
import type { Ended, FeedItem, StepLines } from './store';

/**
 * The conversation as it is read, not as it happened.
 *
 * An agent at work reads files, runs commands and says what it is about to
 * do, a hundred times in a turn. Shown one under another, that is a wall
 * with the answer somewhere at its end. So the work is folded:
 *
 * - **A turn that is over and was answered since** is one line: what was
 *   asked, and under it the first line of the agent's last word. Pressed, it
 *   opens on what was asked, the agent's last word, and between them one line
 *   for everything else, "Worked for 12m: ran 40 commands, read 12 files",
 *   that opens in its turn. What the user did by hand and what the editor
 *   said stand under the line, as they are.
 * - **The latest turn** shows what the agent says along the way, with each
 *   run of three or more steps between two messages folded into one line.
 *   One step or two stand as they are.
 * - What the agent thought is part of the fold and not shown outside one.
 *
 * What needs the user is never folded: a question that waits, a note of
 * danger, a rewind. "All steps" in the head of the conversation shows
 * everything, one under another, as it happened.
 */

/** One line of the conversation as it is drawn: an entry by itself, or a run of entries folded into one. */
export type Row =
  | {
      kind: 'entry';
      key: string;
      entry: FeedItem;
      /** For what the agent says: whether it is its first word of the turn, which is where its name stands. */
      lead: boolean;
    }
  | {
      kind: 'fold';
      key: string;
      entries: FeedItem[];
      /** The work of a whole earlier turn, as opposed to a run of steps in the latest. */
      whole: boolean;
      /** The agent is at it right now: the last step is said under the line. */
      live: boolean;
    }
  | {
      kind: 'turn';
      key: string;
      /** The message the turn began with. */
      asked: Extract<FeedItem, { kind: 'user' }>;
      /** The last thing the agent said in it, when it said anything. */
      answer: Extract<FeedItem, { kind: 'agent' }> | null;
      /** Everything after the message, up to the next one. */
      entries: FeedItem[];
      /** What the turn opens to: the message, one line for the work, and the agent's last word. */
      rows: Row[];
    };

/** Where the choice "All steps" is kept: in this browser, as the theme is. */
export const ALL_STEPS_KEY = 'ae.feed.all';

function stored(): boolean {
  try {
    return localStorage.getItem(ALL_STEPS_KEY) === '1';
  } catch {
    // Storage may be refused; the work is then folded, as designed.
    return false;
  }
}

const [allSteps, setAll] = createSignal(stored());

/** Whether every step is shown, unfolded. */
export { allSteps };

export function setAllSteps(on: boolean) {
  setAll(on);
  try {
    if (on) localStorage.setItem(ALL_STEPS_KEY, '1');
    else localStorage.removeItem(ALL_STEPS_KEY);
  } catch {
    // The choice then holds for this window only.
  }
}

/** A run of this many steps stands as it is: a fold would hide two lines to show one. */
const MOST_UNFOLDED = 2;

/** Whether an entry is work to fold rather than something to read. */
function quiet(entry: FeedItem, latest: boolean, last: boolean): boolean {
  switch (entry.kind) {
    case 'tool':
    case 'thought':
      return true;
    // Of an earlier turn only the last word is read; of the latest, every word.
    case 'agent':
      return !latest && !last;
    case 'plan':
      return !latest;
    case 'permission':
      return entry.answered && !latest;
    default:
      return false;
  }
}

/**
 * What stands under the line of a turn that is over, and not inside it: what needs the user (a
 * question that waits, a rewind), what the user did by hand, and what the editor said of the turn.
 */
function staysOut(entry: FeedItem): boolean {
  switch (entry.kind) {
    case 'rewound':
    case 'notice':
    case 'tracker':
    case 'edit':
    case 'file':
    case 'block':
    case 'git':
      return true;
    case 'permission':
      return !entry.answered;
    default:
      return false;
  }
}

/**
 * The rows of a conversation. `working` is whether the agent has the turn right now;
 * `everything` shows each entry by itself, as it happened.
 */
export function rowsOf(feed: readonly FeedItem[], working: boolean, everything: boolean): Row[] {
  const rows: Row[] = [];
  const lastUser = feed.map((entry) => entry.kind).lastIndexOf('user');
  let spoke = false;
  const push = (into: Row[], entry: FeedItem, index: number) => {
    if (entry.kind === 'user') spoke = false;
    into.push({ kind: 'entry', key: `e:${index}`, entry, lead: entry.kind === 'agent' && !spoke });
    if (entry.kind === 'agent') spoke = true;
  };
  if (everything) {
    feed.forEach((entry, index) => push(rows, entry, index));
    return rows;
  }

  // Each turn runs from one message of the user up to the next.
  let from = 0;
  while (from < feed.length) {
    let to = from + 1;
    while (to < feed.length && feed[to]!.kind !== 'user') to += 1;
    const latest = from >= lastUser;
    let lastWord = -1;
    for (let index = from; index < to; index += 1) if (feed[index]!.kind === 'agent') lastWord = index;

    const turn: Row[] = [];
    let run: { entry: FeedItem; index: number }[] = [];
    const flush = (atEnd: boolean) => {
      // A thought is read only inside a fold: by itself it is not a step.
      const steps = run.filter((one) => one.entry.kind !== 'thought');
      if (steps.length >= MOST_UNFOLDED + 1) {
        const first = run[0]!;
        turn.push({
          kind: 'fold',
          key: `f:${first.index}:${first.entry.at}`,
          entries: run.map((one) => one.entry),
          whole: !latest,
          live: latest && working && atEnd,
        });
      } else {
        for (const one of steps) push(turn, one.entry, one.index);
      }
      run = [];
    };
    for (let index = from; index < to; index += 1) {
      const entry = feed[index]!;
      if (quiet(entry, latest, index === lastWord)) {
        run.push({ entry, index });
        continue;
      }
      flush(false);
      push(turn, entry, index);
    }
    flush(to === feed.length);

    // A turn that was answered since is one line, which opens on the rows above. What needs the
    // user, what the user did and what the editor said stand under that line, never inside it.
    const asked = feed[from]!;
    if (!latest && asked.kind === 'user') {
      const answer = lastWord >= 0 ? feed[lastWord]! : null;
      rows.push({
        kind: 'turn',
        key: `t:${from}:${asked.at}`,
        asked,
        answer: answer?.kind === 'agent' ? answer : null,
        entries: feed.slice(from + 1, to),
        rows: turn.filter((row) => row.kind !== 'entry' || !staysOut(row.entry)),
      });
      rows.push(...turn.filter((row) => row.kind === 'entry' && staysOut(row.entry)));
    } else rows.push(...turn);
    from = to;
  }
  return rows;
}

/**
 * The rows as they were, wherever nothing changed: a row that is the same row keeps what is
 * drawn for it, so a fold that was opened stays open and a message being read does not jump.
 */
export function keepRows(before: readonly Row[], now: Row[]): Row[] {
  const known = new Map(before.map((row) => [row.key, row]));
  return now.map((row) => {
    const was = known.get(row.key);
    if (!was || was.kind !== row.kind) return row;
    if (row.kind === 'turn' && was.kind === 'turn') {
      const inside = keepRows(was.rows, row.rows);
      const same =
        was.asked === row.asked &&
        was.answer === row.answer &&
        inside.length === was.rows.length &&
        inside.every((one, index) => one === was.rows[index]);
      return same ? was : { ...row, rows: inside };
    }
    if (row.kind === 'entry' && was.kind === 'entry')
      return was.entry === row.entry && was.lead === row.lead ? was : row;
    if (row.kind === 'fold' && was.kind === 'fold') {
      const same =
        was.entries.length === row.entries.length &&
        was.entries.every((entry, index) => entry === row.entries[index]) &&
        was.whole === row.whole &&
        was.live === row.live;
      return same ? was : row;
    }
    return row;
  });
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "45s", "3m 12s", "1h 4m": how long something took. */
export function tookWords(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  return minutes % 60 === 0 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** What a run of entries came to, counted: "ran 3 commands", "read 2 files". Files are counted once each. */
export function foldParts(entries: readonly FeedItem[]): string[] {
  const tools = entries.filter((entry): entry is Extract<FeedItem, { kind: 'tool' }> => entry.kind === 'tool');
  const of = (kind: string) => tools.filter((tool) => tool.toolKind === kind);
  const files = (kind: string) => new Set(of(kind).map((tool) => tool.path ?? tool.title)).size;
  const known = ['execute', 'read', 'edit', 'delete', 'search', 'fetch'];
  const others = tools.filter((tool) => !known.includes(tool.toolKind)).length;
  const said = entries.filter((entry) => entry.kind === 'agent').length;
  const parts: [number, string][] = [
    [of('execute').length, `ran ${count(of('execute').length, 'command', 'commands')}`],
    [files('read'), `read ${count(files('read'), 'file', 'files')}`],
    [files('edit'), `edited ${count(files('edit'), 'file', 'files')}`],
    [files('delete'), `deleted ${count(files('delete'), 'file', 'files')}`],
    [of('search').length, `searched ${count(of('search').length, 'time', 'times')}`],
    [of('fetch').length, `fetched ${count(of('fetch').length, 'page', 'pages')}`],
    [others, count(others, 'other step', 'other steps')],
    [said, `said ${count(said, 'thing', 'things')} along the way`],
  ];
  return parts.filter(([n]) => n > 0).map(([, words]) => words);
}

/** How many steps of a run were not done. */
export function foldFailed(entries: readonly FeedItem[]): number {
  return entries.filter((entry) => entry.kind === 'tool' && entry.status === 'failed').length;
}

/**
 * The line a fold is closed to. A run of steps says what they were: "Ran 3 commands, read 2 files".
 * The work of a whole turn says how long it took and how much it was: the rest is inside.
 */
export function foldWords(entries: readonly FeedItem[], whole: boolean): string {
  const parts = foldParts(entries);
  if (!whole) {
    const what = parts.length > 0 ? parts.join(', ') : count(entries.length, 'step', 'steps');
    return what.charAt(0).toUpperCase() + what.slice(1);
  }
  const steps = entries.filter((entry) => entry.kind === 'tool').length;
  const said = entries.filter((entry) => entry.kind === 'agent').length;
  const much = [steps > 0 ? count(steps, 'step', 'steps') : '', said > 0 ? count(said, 'message', 'messages') : '']
    .filter(Boolean)
    .join(', ');
  const took = entries.length > 0 ? entries[entries.length - 1]!.at - entries[0]!.at : 0;
  // A conversation that was brought in may not say when each thing happened.
  const worked = took >= 1000 ? `Worked for ${tookWords(took)}` : 'Worked';
  return much ? `${worked} · ${much}` : worked;
}

/** The first line of a text, cut to a length that fits a row. `null` when the text is that line already. */
export function oneLine(text: string, most = 96): string | null {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const first = (lines[0] ?? '').trim();
  if (lines.length <= 1 && first.length <= most && first === text.trim()) return null;
  return first.length > most ? `${first.slice(0, most - 1)}…` : `${first} …`;
}

/**
 * The first line of what the agent said, as words to read in a line: without the marks of
 * Markdown, and with a link or a piece of code by its text. Empty when nothing was said.
 */
export function gistOf(text: string): string {
  const line =
    text
      .split('\n')
      .map((one) => one.trim())
      .find((one) => one !== '' && !one.startsWith('```')) ?? '';
  return line
    .replace(/^(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|`)(.+?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The last part of a path: its file's name. */
const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;

/**
 * The lines a step changed in the file it names, once the core counted them from the real change.
 * `null` before that, for a step whose agent sent nothing to count, and for a change of no line.
 */
export function changedLines(tool: Extract<FeedItem, { kind: 'tool' }>): StepLines | null {
  const path = tool.path;
  if (!path) return null;
  const found =
    tool.lines.find((one) => one.path === path) ??
    // An agent may name the file of a change by its name alone: with one file changed, it is this one.
    (tool.lines.length === 1 && nameOf(tool.lines[0]!.path) === nameOf(path) ? tool.lines[0]! : null);
  return found && found.added + found.removed > 0 ? found : null;
}

/** "12 lines added, 3 taken out": the lines a step changed, as they are read out beside "+12 −3". */
export function linesSaid(lines: StepLines): string {
  const added = lines.added > 0 ? `${count(lines.added, 'line', 'lines')} added` : '';
  const removed =
    lines.removed > 0 ? `${lines.added > 0 ? lines.removed : count(lines.removed, 'line', 'lines')} taken out` : '';
  return [added, removed].filter(Boolean).join(', ');
}

/** "passed", "failed · exit 1", or "failed" when a signal stopped it: how a command ended. */
export function endedWords(ended: Ended): string {
  if (ended.passed) return 'passed';
  return ended.code === null ? 'failed' : `failed · exit ${ended.code}`;
}
