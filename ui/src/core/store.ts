import { batch, createSignal } from 'solid-js';
import { createStore, produce, reconcile } from 'solid-js/store';
import { namesFrom, type AttachedName, type AttachedToSend, type Command } from './attached';
import { core, isConnectionLost, type CoreEvent } from './client';
import type { Detail as ConversationDetail, Listing } from './imports';
import { forget } from './kept';
import { doneSending, sendingIn, showSending } from './sending';
import type { StartFrom } from './startFrom';
import { setWork } from './work';
import type { CodeHost, OwnTracker, Tracker } from './trackers';

export type AgentDef = {
  id: string;
  name: string;
  short: string;
  vendor: string;
  available: boolean;
  note: string | null;
  spendsTokens: boolean;
  /**
   * How the editor talks to it: the Agent Client Protocol, or not at all. An
   * agent that speaks no protocol runs in a terminal, and messages are typed into it.
   */
  speaks?: 'acp' | 'terminal';
  /** True for the agent picked in Settings as the one a new task starts with. */
  isDefault?: boolean;
};

export type Project = { id: string; name: string; path: string; folder: string | null; createdAt: number };

/** `asleep` means no agent process: the next message starts one. */
export type TaskState = 'idle' | 'running' | 'waiting_permission' | 'asleep';

export type TaskInfo = {
  id: string;
  projectId: string;
  title: string;
  agentId: string;
  cwd: string;
  branch: string | null;
  /** The branch the task's branch was started from. */
  baseBranch?: string | null;
  /** The issue this task was started from, if any. */
  issue?: TaskIssue | null;
  createdAt: number;
  seenSeq: number;
  state: TaskState;
  /** What the running agent offers to set. Absent while no agent is running. */
  config?: TaskConfig | null;
  /** The race this task is an entrant of, until one result is picked. */
  race?: RaceRef | null;
};

/** A race as its entrants know it: its id and every task it started with, in the order of their agents. */
export type RaceRef = { id: string; tasks: string[] };

/** One setting an agent offers for a session, such as its model or its mode. */
export type ConfigOption = {
  id: string;
  name: string;
  description?: string | null;
  /** "mode", "model", "thought_level" and the like; agents may leave it out. */
  category?: string | null;
  currentValue: string;
  options: { value: string; name: string; description?: string | null }[];
};

export type TaskConfig = {
  options: ConfigOption[];
  /** The commands the agent says it knows: a message that begins with "/name" runs one. */
  commands: Command[];
  /** True when the running agent takes pictures in a message. */
  images?: boolean;
  /** True when it takes sound. */
  audio?: boolean;
  /** True when it takes text as a resource of its own beside the message. Otherwise such text is written into the message. */
  embedded?: boolean;
  /** The terminal the agent runs in, for one that speaks no protocol. */
  terminal?: number | null;
};

/** A picture of a message, as the conversation names it. Its bytes are asked for by `pictureUrl`. */
export type PictureName = { id: string; name: string; mimeType: string; size: number };
/** A picture on its way to the agent: its bytes in base64. */
export type PictureToSend = { name: string; mimeType: string; data: string };

/** How full the agent's context is and what the session has cost, as the agent reports it. */
export type Usage = { used: number; size: number; cost: number | null; currency: string };

export type TaskIssue = { key: string; id: string; url: string; title: string; source: Tracker };

export type PermissionOption = { optionId: string; name: string; kind: string };
export type Diff = { path: string; oldText: string; newText: string };

/**
 * One thing shown in the agent pane, in the order it happened. `seq` is the number of the event
 * that put it there, so a moment of the task that is known by its number (a checkpoint) has its
 * exact place in the conversation.
 */
export type FeedItem = FeedEntry & { seq?: number };

type FeedEntry =
  | { kind: 'user'; text: string; edited: string[]; images: PictureName[]; attached: AttachedName[]; at: number }
  | { kind: 'edit'; path: string; at: number }
  /** A block of the plan was added by the user or built by an agent. */
  | {
      kind: 'block';
      action: 'added' | 'built';
      blockId: string;
      what: 'block' | 'note';
      text: string;
      by: string;
      at: number;
    }
  | {
      /** The user made, renamed or deleted a file in the tree. */
      kind: 'file';
      action: 'created' | 'renamed' | 'deleted' | 'restored';
      path: string;
      to: string | null;
      /** For a deletion: the name it is kept under, until it is put back. */
      keptAs: string | null;
      at: number;
    }
  | {
      /** What one agent of a team handed to the next, carried by the editor. */
      kind: 'note';
      role: string;
      from: string;
      to: string;
      text: string;
      at: number;
    }
  | { kind: 'git'; action: string; subject: string; short: string; at: number }
  | { kind: 'tracker'; text: string; failed: boolean; at: number }
  | { kind: 'agent'; text: string; at: number }
  | { kind: 'thought'; text: string; at: number }
  | {
      kind: 'tool';
      id: string;
      title: string;
      toolKind: string;
      status: string;
      path: string | null;
      diff: Diff | null;
      /** The lines the step added and took out, by file, once it is done and the core could count them. */
      lines: StepLines[];
      /** How a command ended, when the core knows it for sure. */
      ended: Ended | null;
      at: number;
    }
  | { kind: 'plan'; entries: { content: string; status: string }[]; at: number }
  | {
      kind: 'permission';
      requestId: string;
      title: string;
      toolKind: string;
      diff: Diff | null;
      options: PermissionOption[];
      answered: boolean;
      chosen: string | null;
      at: number;
    }
  | { kind: 'notice'; text: string; tone: 'muted' | 'danger'; at: number }
  | {
      /** The code was put back as it was at a checkpoint. `undo` is the checkpoint that takes this back. */
      kind: 'rewound';
      label: string;
      toAt: number;
      files: number;
      kept: string[];
      droppedMessages: boolean;
      undo: number;
      at: number;
    };

/** The lines one step of an agent added to a file and took out of it, counted by the core from the real change. */
export type StepLines = { path: string; added: number; removed: number };

/** How a command an agent ran ended: whether it exited with 0, and the code it exited with when that is known. */
export type Ended = { passed: boolean; code: number | null };

/** Who wrote a stretch of lines since the last review. Lines count from 1. */
export type Run = { from: number; to: number; who: 'agent' | 'you' };

/** What is not as it was at the last review, for one file. */
export type FileReview = {
  path: string;
  runs: Run[];
  agentLines: number;
  yourLines: number;
  exists: boolean;
  existed: boolean;
};

/** A task as the interface holds it: what the core says plus the feed built from its events. */
export type Task = {
  info: TaskInfo;
  feed: FeedItem[];
  /** Number of the last event applied, so an event is never applied twice. */
  lastSeq: number;
  /** When the last event arrived, for "where you stopped". */
  lastAt: number;
  /** The files that are not as they were at the last review. */
  changed: FileReview[];
  /** The newest note on the context, or `null` before the agent has sent one. */
  usage: Usage | null;
  /** What the task cost in agent sessions that have ended. The running one is in `usage`. */
  spentBefore: number;
  /** How many turns of its agent have ended, well or with an error. Absent before the history is read. */
  turnsOver?: number;
};

/** A chat beside a task's own conversation, as the core describes it: a conversation of its own, with its own agent. */
export type ChatInfo = {
  id: string;
  taskId: string;
  /** "Chat 2" until the first message, then the first line of that message. */
  title: string;
  agentId: string;
  /** True when the user let its agent change files. A chat only reads until then. */
  writes: boolean;
  createdAt: number;
  state: TaskState;
  config?: TaskConfig | null;
};

/**
 * A chat as the interface holds it. It is shaped like a task, so the pane shows the main chat and
 * any other with the same code: `info` is the task's, with the chat's own name, agent, state and
 * settings in place of the task's, and `feed` is built from the chat's own events.
 */
export type Chat = Task & { chat: { id: string; taskId: string; writes: boolean } };

/** What a task has cost so far, in every session it has had. */
export function spentOn(task: Task): number {
  return task.spentBefore + (task.usage?.cost ?? 0);
}

type AppInfo = {
  version: string;
  platform: string;
  cwd: string | null;
  dataDir: string;
  /** False until the user has been through the first run, or has put it aside. */
  onboarded?: boolean;
};

const [state, setState] = createStore<{
  ready: boolean;
  app: AppInfo | null;
  agents: AgentDef[];
  projects: Project[];
  tasks: Record<string, Task>;
  /** The chats beside the tasks' own conversations, by their own ids. */
  chats: Record<string, Chat>;
}>({ ready: false, app: null, agents: [], projects: [], tasks: {}, chats: {} });

export { state };

/** Which project Home shows; `null` means all of them. */
export const [projectFilter, setProjectFilter] = createSignal<string | null>(null);

/**
 * What the core says it knows for sure of a step, as it comes with the update that made it known
 * (see `steps.rs`): the lines a change made, and how a command ended. Nothing, while it knows nothing.
 */
function stepFacts(step: any, cwd: string): { lines?: StepLines[]; ended?: Ended } {
  if (!step || typeof step !== 'object') return {};
  const facts: { lines?: StepLines[]; ended?: Ended } = {};
  const lines: StepLines[] = (Array.isArray(step.lines) ? step.lines : [])
    .filter((one: any) => typeof one?.path === 'string' && Number.isInteger(one.added) && Number.isInteger(one.removed))
    .map((one: any) => ({ path: inTask(cwd, one.path), added: one.added, removed: one.removed }));
  if (lines.length > 0) facts.lines = lines;
  if (typeof step.ended?.passed === 'boolean') {
    facts.ended = { passed: step.ended.passed, code: Number.isInteger(step.ended.code) ? step.ended.code : null };
  }
  return facts;
}

function firstDiff(content: unknown): Diff | null {
  if (!Array.isArray(content)) return null;
  const found = content.find((block) => block && block.type === 'diff');
  if (!found) return null;
  return { path: String(found.path ?? ''), oldText: String(found.oldText ?? ''), newText: String(found.newText ?? '') };
}

/** A folder's path without the slashes at its end, whichever way they lean. */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === '/' || path[end - 1] === '\\')) end--;
  return path.slice(0, end);
}

/** Agents name files by their full path; inside a task the path from its folder reads better. */
export function inTask(cwd: string, path: string): string {
  const root = withoutTrailingSlashes(cwd);
  if (path.startsWith(root + '/') || path.startsWith(root + '\\')) {
    return path.slice(root.length + 1).replace(/\\/g, '/');
  }
  return path;
}

function firstPath(call: any, cwd: string): string | null {
  const location = Array.isArray(call?.locations) ? call.locations[0] : null;
  return location?.path ? inTask(cwd, String(location.path)) : null;
}

/** "Edit /long/path/to/src/a.ts" reads better as "Edit src/a.ts". */
function shortTitle(title: string, cwd: string): string {
  const root = withoutTrailingSlashes(cwd);
  return root
    ? title
        .split(root + '/')
        .join('')
        .split(root + '\\')
        .join('')
    : title;
}

function stopReasonText(reason: string): string | null {
  switch (reason) {
    case 'end_turn':
      return null;
    case 'cancelled':
      return 'You stopped this turn.';
    case 'max_tokens':
      return 'The agent ran out of room in its context.';
    case 'max_turn_requests':
      return 'The agent reached its limit of steps for one turn.';
    case 'refusal':
      return 'The agent refused to continue.';
    default:
      return `The turn ended: ${reason}.`;
  }
}

/** Applies one event from the core to a task. Events are applied in order, once. */
export function applyEvent(task: Task, event: any) {
  const before = task.feed.length;
  applyOne(task, event);
  // What the event put in the conversation carries its number. Words that come in pieces keep the first one's.
  if (typeof event.seq !== 'number') return;
  for (let index = before; index < task.feed.length; index++) task.feed[index]!.seq ??= event.seq;
}

function applyOne(task: Task, event: any) {
  if (typeof event.seq === 'number') {
    if (event.seq <= task.lastSeq) return;
    task.lastSeq = event.seq;
  }
  const at: number = event.at ?? Date.now();
  task.lastAt = at;
  const feed = task.feed;
  const last = feed[feed.length - 1];

  switch (event.type) {
    case 'state':
      task.info.state = event.state;
      // Settings belong to a running agent: a sleeping task has none to show.
      if (event.state === 'asleep') task.info.config = null;
      return;
    case 'agent_started':
      if (event.resumed) {
        feed.push({
          kind: 'notice',
          text: event.loaded
            ? 'The agent was started again and picked its session up where it stopped.'
            : 'The agent was started again and told what was said before.',
          tone: 'muted',
          at,
        });
      }
      return;
    case 'agent_switched':
      task.info.agentId = String(event.to);
      // The new agent starts with an empty context and its own bill.
      task.spentBefore += task.usage?.cost ?? 0;
      task.usage = null;
      feed.push({
        kind: 'notice',
        text: `${event.chat ? 'This chat' : 'The task'} was handed from ${event.fromName ?? event.from} to ${event.toName ?? event.to}. With your next message ${event.toName ?? event.to} is told what was said so far.`,
        tone: 'muted',
        at,
      });
      return;
    case 'task_moved':
      feed.push({
        kind: 'notice',
        text: `The task moved from ${event.fromName} to ${event.toName}${event.branch ? `, on the branch ${event.branch}` : ''}. ${
          event.discarded
            ? `What was done in ${event.fromName} was thrown away.`
            : `What was done in ${event.fromName} stays there.`
        }${event.told ? '' : ' The agent is told what was said so far with your next message.'}`,
        tone: 'muted',
        at,
      });
      return;
    case 'user_message':
      feed.push({
        kind: 'user',
        text: event.text,
        edited: Array.isArray(event.edited) ? event.edited : [],
        images: Array.isArray(event.images) ? (event.images as PictureName[]) : [],
        attached: namesFrom(event.attached),
        at,
      });
      return;
    case 'user_edit':
      feed.push({ kind: 'edit', path: String(event.path), at });
      return;
    case 'plan_block':
      feed.push({
        kind: 'block',
        action: event.action === 'built' ? 'built' : 'added',
        blockId: String(event.blockId ?? ''),
        what: event.kind === 'note' ? 'note' : 'block',
        text: String(event.text ?? ''),
        by: String(event.by ?? 'you'),
        at,
      });
      return;
    case 'agent_note':
      // A note an agent left through the editor's own tools, for whoever works on the task next.
      feed.push({
        kind: 'note',
        role: 'note',
        from: String(event.from ?? 'An agent'),
        to: '',
        text: String(event.text ?? ''),
        at,
      });
      return;
    case 'team_note':
      feed.push({
        kind: 'note',
        role: String(event.role ?? ''),
        from: String(event.from ?? ''),
        to: String(event.to ?? ''),
        text: String(event.text ?? ''),
        at,
      });
      return;
    case 'user_file': {
      const keptAs = typeof event.keptAs === 'string' ? event.keptAs : null;
      if (event.action === 'restored') {
        // The deletion it takes back has nothing left to put back.
        const deleted = feed.findLast((entry) => entry.kind === 'file' && entry.keptAs === keptAs);
        if (deleted && deleted.kind === 'file') deleted.keptAs = null;
      }
      feed.push({
        kind: 'file',
        action: event.action,
        path: String(event.path),
        to: typeof event.to === 'string' ? event.to : null,
        keptAs: event.action === 'deleted' ? keptAs : null,
        at,
      });
      return;
    }
    case 'tracker':
      feed.push({ kind: 'tracker', text: String(event.text ?? ''), failed: Boolean(event.failed), at });
      return;
    case 'git':
      feed.push({
        kind: 'git',
        action: String(event.action),
        subject: String(event.subject ?? ''),
        short: String(event.short ?? ''),
        at,
      });
      return;
    case 'update': {
      const update = event.update ?? {};
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const text = update.content?.text ?? '';
          if (last?.kind === 'agent') last.text += text;
          else feed.push({ kind: 'agent', text, at });
          return;
        }
        case 'agent_thought_chunk': {
          const text = update.content?.text ?? '';
          if (last?.kind === 'thought') last.text += text;
          else feed.push({ kind: 'thought', text, at });
          return;
        }
        case 'tool_call': {
          const facts = stepFacts(event.step, task.info.cwd);
          feed.push({
            kind: 'tool',
            id: String(update.toolCallId),
            title: shortTitle(String(update.title ?? 'Tool call'), task.info.cwd),
            toolKind: String(update.kind ?? 'other'),
            status: String(update.status ?? 'pending'),
            path: firstPath(update, task.info.cwd),
            diff: firstDiff(update.content),
            lines: facts.lines ?? [],
            ended: facts.ended ?? null,
            at,
          });
          return;
        }
        case 'tool_call_update': {
          // The newest match wins: a restarted agent numbers its tool calls from one again.
          const item = feed.findLast((entry) => entry.kind === 'tool' && entry.id === update.toolCallId);
          if (item && item.kind === 'tool') {
            if (update.status) item.status = String(update.status);
            if (update.title) item.title = shortTitle(String(update.title), task.info.cwd);
            // Real agents often name the kind and the file only once the call is under way.
            if (update.kind) item.toolKind = String(update.kind);
            item.path = firstPath(update, task.info.cwd) ?? item.path;
            const diff = firstDiff(update.content);
            if (diff) item.diff = diff;
            const facts = stepFacts(event.step, task.info.cwd);
            if (facts.lines) item.lines = facts.lines;
            if (facts.ended) item.ended = facts.ended;
          }
          return;
        }
        case 'plan': {
          const entries = (update.entries ?? []).map((entry: any) => ({
            content: String(entry.content ?? ''),
            status: String(entry.status ?? 'pending'),
          }));
          // One plan per turn: a newer plan replaces the one shown.
          const lastUser = feed.map((entry) => entry.kind).lastIndexOf('user');
          const existing = feed.findIndex((entry, index) => index > lastUser && entry.kind === 'plan');
          if (existing >= 0) feed[existing] = { kind: 'plan', entries, at };
          else feed.push({ kind: 'plan', entries, at });
          return;
        }
        case 'usage_update': {
          const used = Number(update.used);
          const size = Number(update.size);
          if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return;
          // Agents send many of these in a turn and name the cost only in some: the last one named stands.
          const amount = update.cost?.amount;
          const before = task.usage?.cost ?? null;
          const cost = typeof amount === 'number' && Number.isFinite(amount) ? amount : before;
          // A new session counts its cost from zero again: what the last one cost is kept.
          if (cost !== null && before !== null && cost < before) task.spentBefore += before;
          const currency = String(update.cost?.currency ?? task.usage?.currency ?? 'USD');
          task.usage = { used, size, cost, currency };
          return;
        }
        default:
          return;
      }
    }
    case 'permission_request': {
      const call = event.toolCall ?? {};
      feed.push({
        kind: 'permission',
        requestId: String(event.requestId),
        title: shortTitle(String(call.title ?? 'An action'), task.info.cwd),
        toolKind: String(call.kind ?? 'other'),
        diff: firstDiff(call.content),
        options: (event.options ?? []) as PermissionOption[],
        answered: false,
        chosen: null,
        at,
      });
      return;
    }
    case 'permission_resolved': {
      const item = feed.findLast((entry) => entry.kind === 'permission' && entry.requestId === event.requestId);
      if (item && item.kind === 'permission') {
        item.answered = true;
        item.chosen = event.optionId ?? null;
      }
      return;
    }
    case 'race_review':
      // The message before this one asked the agent to review another result of the same race.
      feed.push({
        kind: 'notice',
        text: `You asked for a review of ${event.ofName ?? 'another agent'}'s result. Its change is in the message above.`,
        tone: 'muted',
        at,
      });
      return;
    case 'race_judge': {
      // The message before this one asked the agent to pick the best result of its race.
      const count = Array.isArray(event.among) ? event.among.length : 0;
      feed.push({
        kind: 'notice',
        text: `You asked it to pick the best of ${count === 2 ? 'two' : count === 3 ? 'three' : count === 4 ? 'four' : count} results. Their changes are in the message above.`,
        tone: 'muted',
        at,
      });
      return;
    }
    case 'rewound':
      feed.push({
        kind: 'rewound',
        label: String(event.label ?? ''),
        toAt: Number(event.toAt ?? at),
        files: Number(event.files ?? 0),
        kept: Array.isArray(event.kept) ? event.kept.map(String) : [],
        droppedMessages: Boolean(event.droppedMessages),
        undo: Number(event.undo),
        at,
      });
      return;
    case 'turn_end': {
      task.turnsOver = (task.turnsOver ?? 0) + 1;
      const text = stopReasonText(String(event.stopReason));
      if (text) feed.push({ kind: 'notice', text, tone: 'muted', at });
      return;
    }
    case 'error':
      // A turn that failed is over too: the agent waits for the user as after any other.
      task.turnsOver = (task.turnsOver ?? 0) + 1;
      feed.push({ kind: 'notice', text: String(event.message ?? 'The agent failed'), tone: 'danger', at });
      return;
    default:
      return;
  }
}

/**
 * Lets a reading go on that nobody waits for. The connection may go away under it: then there is
 * nothing to do and nothing to say, for everything is read anew once the core is back
 * (`link.open`). Anything else that goes wrong is a mistake, and stays one that is seen.
 */
function goOn(reading: Promise<unknown>) {
  void reading.catch((error: unknown) => {
    if (!isConnectionLost(error)) throw error;
  });
}

/**
 * What came for the lists of tasks and is not in them yet, and the wait before it is taken in.
 * Whatever changes a task has every list that counts tasks counted again and Home drawn anew. When
 * the page opens, the core answers for every task at once: taken in one by one, those answers
 * cost the square of the number of tasks, and with a hundred of them whatever the user asks for
 * meanwhile waits for seconds. So what comes within a moment is taken in together.
 */
const GATHER_MS = 40;
let gathered: (() => void)[] = [];

/** Takes something into the store with whatever else comes within a moment. Resolves when it is in. */
function takeInTogether(apply: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    // One that cannot be taken in keeps none of the others out.
    gathered.push(() => {
      try {
        apply();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    if (gathered.length > 1) return;
    setTimeout(() => {
      const all = gathered;
      gathered = [];
      batch(() => {
        for (const one of all) one();
      });
    }, GATHER_MS);
  });
}

type TakeIn = (apply: () => void) => void | Promise<void>;

/** Takes something into the store at once: for what comes alone. */
const takeInNow: TakeIn = (apply) => apply();

/**
 * Live events that arrived for a task whose history is still being fetched.
 * They are applied after the history, so nothing is skipped and nothing is shown twice.
 */
const waitingForHistory = new Map<string, any[]>();

function addTask(info: TaskInfo) {
  if (state.tasks[info.id]) return;
  waitingForHistory.set(info.id, []);
  setState('tasks', info.id, {
    info,
    feed: [],
    lastSeq: -1,
    lastAt: info.createdAt,
    changed: [],
    usage: null,
    spentBefore: 0,
  });
  void loadChanged(info.id);
}

/** Asks the core which files of a task are waiting for review. */
async function loadChanged(taskId: string) {
  try {
    const result = await core.request<{ files: FileReview[] }>('review.list', { taskId });
    if (state.tasks[taskId]) setState('tasks', taskId, 'changed', reconcile(result.files, { key: 'path' }));
  } catch {
    // The marks are a convenience; the task works without them.
  }
}

function applyTo(taskId: string, events: any[]) {
  if (!state.tasks[taskId]) return;
  setState(
    'tasks',
    taskId,
    produce((task: Task) => {
      for (const event of events) applyEvent(task, event);
    }),
  );
}

/**
 * Rebuilds a task's feed from its stored history.
 * `current` is the state the core reported before the history was asked for.
 * It is where the task starts from; the history is read later, so a state it
 * holds is newer and wins, and a live event that came after wins over both.
 * (The reported state must not be put on top of the history: a question the
 * agent asked in between would then be shown, but the task would not be
 * "waiting for you" until its next change of state.)
 */
async function loadHistory(taskId: string, current: TaskState, takeIn: TakeIn = takeInNow) {
  if (!waitingForHistory.has(taskId)) waitingForHistory.set(taskId, []);
  const history = await core.request<{ events: any[] }>('tasks.history', { taskId });
  // eslint-disable-next-line solid/reactivity -- called once, when the history is taken in: it reads what is current then
  await takeIn(() => {
    // Live events are held until this very moment: one that came while the history waited is among them.
    const live = waitingForHistory.get(taskId) ?? [];
    waitingForHistory.delete(taskId);
    if (!state.tasks[taskId]) return;
    setState(
      'tasks',
      taskId,
      produce((task: Task) => {
        task.feed = [];
        task.lastSeq = -1;
        task.usage = null;
        task.spentBefore = 0;
        task.turnsOver = 0;
        // The state event of a past sleep must not hide what the running agent offers now.
        const config = task.info.config;
        task.info.state = current;
        for (const event of history.events) applyEvent(task, event);
        if (task.info.state !== 'asleep') task.info.config = config;
        for (const event of live) applyEvent(task, event);
      }),
    );
  });
}

// ----- the chats beside a task's own conversation -----

/** A chat as a conversation of its task: the task's folder and project, the chat's own name, agent, state and settings. */
function talkInfo(chat: ChatInfo, of: TaskInfo): TaskInfo {
  return {
    id: of.id,
    projectId: of.projectId,
    title: chat.title,
    agentId: chat.agentId,
    cwd: of.cwd,
    branch: of.branch,
    createdAt: chat.createdAt,
    seenSeq: -1,
    state: chat.state,
    config: chat.config ?? null,
  };
}

function addChatHere(info: ChatInfo) {
  const task = state.tasks[info.taskId];
  if (!task || state.chats[info.id]) return;
  waitingForHistory.set(info.id, []);
  setState('chats', info.id, {
    info: talkInfo(info, task.info),
    feed: [],
    lastSeq: -1,
    lastAt: info.createdAt,
    changed: [],
    usage: null,
    spentBefore: 0,
    chat: { id: info.id, taskId: info.taskId, writes: info.writes },
  });
}

/** Takes in what the core says a chat is now: its name, its agent, whether it may change files. */
function updateChatHere(info: ChatInfo) {
  if (!state.chats[info.id]) return;
  setState(
    'chats',
    info.id,
    produce((chat: Chat) => {
      chat.info.title = info.title;
      chat.info.agentId = info.agentId;
      chat.chat.writes = info.writes;
    }),
  );
}

function removeChatHere(chatId: string) {
  waitingForHistory.delete(chatId);
  if (state.chats[chatId]) setState('chats', chatId, undefined!);
}

/** Rebuilds a chat's feed from its stored history, the way `loadHistory` does for a task. */
async function loadChatHistory(chatId: string, current: TaskState, takeIn: TakeIn = takeInNow) {
  if (!waitingForHistory.has(chatId)) waitingForHistory.set(chatId, []);
  const history = await core.request<{ events: any[] }>('chats.history', { chatId });
  // eslint-disable-next-line solid/reactivity -- called once, when the history is taken in: it reads what is current then
  await takeIn(() => {
    const live = waitingForHistory.get(chatId) ?? [];
    waitingForHistory.delete(chatId);
    if (!state.chats[chatId]) return;
    setState(
      'chats',
      chatId,
      produce((chat: Chat) => {
        chat.feed = [];
        chat.lastSeq = -1;
        chat.usage = null;
        chat.spentBefore = 0;
        const config = chat.info.config;
        chat.info.state = current;
        for (const event of history.events) applyEvent(chat, event);
        if (chat.info.state !== 'asleep') chat.info.config = config;
        for (const event of live) applyEvent(chat, event);
      }),
    );
  });
}

/** The chats of a task beside its own conversation, oldest first. */
export function chatsOf(taskId: string): Chat[] {
  return Object.values(state.chats)
    .filter((chat) => chat.chat.taskId === taskId)
    .sort((a, b) => a.info.createdAt - b.info.createdAt);
}

/** Adds a chat to a task, with the agent named. No agent is started yet: the first message starts it. */
export async function addChat(taskId: string, agentId: string): Promise<string> {
  const info = await core.request<ChatInfo>('chats.add', { taskId, agentId });
  if (!state.chats[info.id]) {
    addChatHere(info);
    goOn(loadChatHistory(info.id, info.state));
  }
  return info.id;
}

/** Closes a chat. Its agent is stopped; what was said in it stays stored, but is not shown again. */
export function closeChat(chatId: string) {
  return core.request('chats.close', { chatId });
}

/** Gives a chat to another agent. The new one is told what was said in the chat with the next message. */
export async function setChatAgent(chatId: string, agentId: string) {
  updateChatHere(await core.request<ChatInfo>('chats.setAgent', { chatId, agentId }));
}

/** Says whether a chat's agent may change files. */
export async function setChatWrites(chatId: string, writes: boolean) {
  updateChatHere(await core.request<ChatInfo>('chats.setWrites', { chatId, writes }));
}

async function reloadProjects() {
  setState('projects', reconcile(await core.request<Project[]>('projects.list')));
}

async function reload() {
  // The core cannot know where the user's day begins; "every day at 03:00" is counted on this clock.
  void core.request('automations.clock', { utcOffsetMinutes: -new Date().getTimezoneOffset() }).catch(() => {});
  const [app, agents, projects, tasks, { chats }] = await Promise.all([
    core.request<AppInfo>('app.info'),
    core.request<AgentDef[]>('agents.list'),
    core.request<Project[]>('projects.list'),
    core.request<TaskInfo[]>('tasks.list'),
    core.request<{ chats: ChatInfo[] }>('chats.list'),
  ]);
  // One round for everything the first answers hold. Told task by task, every list that counts tasks is
  // counted again for each of them, and with some hundreds of tasks Home stays blank for seconds.
  batch(() => {
    setState({ app, agents });
    setState('projects', reconcile(projects));

    // Tasks that are gone from the core (archived elsewhere) leave the interface too.
    const alive = new Set(tasks.map((task) => task.id));
    for (const id of Object.keys(state.tasks)) {
      if (!alive.has(id)) setState('tasks', id, undefined!);
    }
    for (const info of tasks) {
      const known = Boolean(state.tasks[info.id]);
      addTask(info);
      setState('tasks', info.id, 'info', info);
      if (known) void loadChanged(info.id);
    }
    // The chats beside the tasks' own conversations: the ones that are gone leave, the others are read anew.
    const open = new Set(chats.map((chat) => chat.id));
    for (const id of Object.keys(state.chats)) {
      if (!open.has(id)) removeChatHere(id);
    }
    for (const info of chats) {
      addChatHere(info);
      updateChatHere(info);
      if (state.chats[info.id]) setState('chats', info.id, 'info', 'config', info.config ?? null);
    }
  });
  await Promise.all([
    ...tasks.map((info) => loadHistory(info.id, info.state, takeInTogether)),
    ...chats.map((info) => loadChatHistory(info.id, info.state, takeInTogether)),
  ]);
  setState('ready', true);
}

/**
 * True for the event with which the core says the user's message itself, so the one shown as on its
 * way gives way to it. The end of a turn says the same in any case: nothing is on its way after it.
 */
function saysTheMessage(event: { type?: unknown }): boolean {
  return event.type === 'user_message' || event.type === 'turn_end';
}

function onEvent(event: CoreEvent) {
  switch (event.event) {
    case 'link.open':
    case 'resync':
      goOn(reload());
      return;
    case 'task.event': {
      if (saysTheMessage(event.data)) doneSending(event.data.taskId);
      const held = waitingForHistory.get(event.data.taskId);
      if (held) held.push(event.data);
      else applyTo(event.data.taskId, [event.data]);
      return;
    }
    case 'chat.event': {
      const chatId = String(event.data.chatId);
      if (saysTheMessage(event.data)) doneSending(chatId);
      const held = waitingForHistory.get(chatId);
      if (held) held.push(event.data);
      else if (state.chats[chatId]) {
        setState(
          'chats',
          chatId,
          produce((chat: Chat) => applyEvent(chat, event.data)),
        );
      }
      return;
    }
    case 'chat.added': {
      const info = event.data as ChatInfo;
      if (state.chats[info.id]) return;
      addChatHere(info);
      if (state.chats[info.id]) goOn(loadChatHistory(info.id, info.state));
      return;
    }
    case 'chat.updated':
      updateChatHere(event.data as ChatInfo);
      return;
    case 'chat.config':
      if (state.chats[event.data.chatId]) setState('chats', event.data.chatId, 'info', 'config', event.data.config);
      return;
    case 'chat.closed':
      removeChatHere(String(event.data.chatId));
      return;
    case 'task.created': {
      const info = event.data as TaskInfo;
      // Which agent a new task starts with follows the one that was used last: the core knows it anew.
      void reloadAgents().catch(() => {});
      if (state.tasks[info.id]) return;
      addTask(info);
      goOn(loadHistory(info.id, info.state));
      return;
    }
    case 'rule.offer':
      // The user has just rewritten a line an agent wrote: the conversation asks whether to keep it as a rule.
      if (state.tasks[event.data.taskId]) {
        setWork(event.data.taskId, {
          ruleOffer: { path: String(event.data.path), was: event.data.was ?? [], now: event.data.now ?? [] },
        });
      }
      return;
    case 'task.updated': {
      const info = event.data as TaskInfo;
      // A task that was handed to another agent changes which agent was used last. Whoever handed it over
      // in this window has the new agent in the task already, so there is nothing here to compare with.
      void reloadAgents().catch(() => {});
      if (state.tasks[info.id]) setState('tasks', info.id, 'info', info);
      return;
    }
    case 'task.reload': {
      // The conversation itself was changed (a rewind took messages out or put them back).
      const task = state.tasks[event.data.taskId];
      if (task) goOn(loadHistory(task.info.id, task.info.state));
      return;
    }
    case 'task.config':
      if (state.tasks[event.data.taskId]) setState('tasks', event.data.taskId, 'info', 'config', event.data.config);
      return;
    case 'race.changed': {
      // A race started or was decided: its tasks are entrants from now on, or ordinary tasks again.
      const race: RaceRef | null = event.data.decided ? null : { id: event.data.raceId, tasks: event.data.tasks };
      for (const id of event.data.tasks as string[]) {
        if (state.tasks[id]) setState('tasks', id, 'info', 'race', race);
      }
      return;
    }
    case 'task.moved':
      // What was kept of the task's screen (open files, folded folders) was of the old folder.
      forget(`task:${event.data.taskId}:`);
      setMovedTimes((was) => ({ ...was, [event.data.taskId]: (was[event.data.taskId] ?? 0) + 1 }));
      return;
    case 'task.archived':
      forget(`task:${event.data.taskId}:`);
      waitingForHistory.delete(event.data.taskId);
      // Its chats go with it.
      for (const chat of chatsOf(event.data.taskId)) removeChatHere(chat.chat.id);
      setState('tasks', event.data.taskId, undefined!);
      void reloadAgents().catch(() => {});
      return;
    case 'projects.changed':
      goOn(reloadProjects());
      return;
    case 'review.changed':
      void loadChanged(event.data.taskId);
      return;
  }
}

/** Connects to the core and keeps the store in step with it. Call once. */
export function startStore() {
  core.onEvent(onEvent);
  core.start();
}

/** What stands in a task for its agent when nobody but the user works on it. The core's word for it. */
export const BY_HAND = 'hand';

/** Whether nobody but the user works on a task: no agent was started for it, and none is until it is handed to one. */
export function isByHand(task: { info: { agentId: string } }): boolean {
  return task.info.agentId === BY_HAND;
}

export function agentOf(task: Task): AgentDef | undefined {
  return state.agents.find((agent) => agent.id === task.info.agentId);
}

export function projectName(projectId: string): string {
  return state.projects.find((project) => project.id === projectId)?.name ?? 'project';
}

export function tasksNewestFirst(): Task[] {
  return Object.values(state.tasks).sort((a, b) => b.info.createdAt - a.info.createdAt);
}

export async function addProject(path: string): Promise<Project> {
  const project = await core.request<Project>('projects.add', { path });
  await reloadProjects();
  return project;
}

/** Puts a project into a folder of projects; an empty name takes it out. The list is read again by the event. */
export function setProjectFolder(projectId: string, folder: string): Promise<Project> {
  return core.request<Project>('projects.setFolder', { projectId, folder });
}

/**
 * What a new task of an agent can be given ahead of its agent: the settings its last session
 * offered, such as its model and how hard it thinks, each on the choice made for the agent last.
 * The mode is not among them. Empty for an agent that has not run a task yet.
 */
export async function agentOffers(agentId: string): Promise<ConfigOption[]> {
  return (await core.request<{ options: ConfigOption[] }>('agents.offers', { agentId })).options;
}

/**
 * Creates a task, starts its agent and sends the first message. Returns the new task's id.
 * `options` is what was chosen for it ahead of its agent: a setting's id and the value picked.
 * `from`: an open request or a branch the task goes on with, on that branch; the text may then
 * be empty, and the agent is told to go on with it.
 */
export async function createTask(
  projectId: string,
  agentId: string,
  text: string,
  options: Record<string, string> = {},
  from: StartFrom | null = null,
): Promise<string> {
  const info = await core.request<TaskInfo>('tasks.create', {
    projectId,
    agentId,
    text,
    options,
    ...(from ? { from } : {}),
  });
  // The "task.created" event may already have added it and started loading; if not, do it here.
  if (!state.tasks[info.id]) {
    addTask(info);
    await loadHistory(info.id, info.state);
  }
  return info.id;
}

/**
 * Starts a task in which an agent sets the editor up: it follows the editor's setup guide, told what the team uses.
 * Returns the new task's id.
 */
export async function startSetup(projectId: string, agentId: string, text: string): Promise<string> {
  const info = await core.request<TaskInfo>('setup.start', { projectId, agentId, text });
  if (!state.tasks[info.id]) {
    addTask(info);
    await loadHistory(info.id, info.state);
  }
  return info.id;
}

/** Takes in a task the core has just made for this window, when the event about it has not done so yet. */
export async function addStartedTask(info: TaskInfo): Promise<void> {
  if (!state.tasks[info.id]) {
    addTask(info);
    await loadHistory(info.id, info.state);
  }
}

/** Every conversation the agents keep on this computer that can be brought in, and the folders of the others. */
export async function conversations(): Promise<Listing> {
  return core.request<Listing>('import.list');
}

/** One conversation read whole: what it changed, where it stopped, who goes on with it. */
export async function conversation(agent: string, sessionId: string, all = false): Promise<ConversationDetail> {
  return core.request<ConversationDetail>('import.show', { agent, sessionId, all });
}

/** Makes a task of one conversation of an agent and returns the task's id. */
export async function bringIn(agent: string, sessionId: string): Promise<string> {
  const info = await core.request<TaskInfo>('import.take', { agent, sessionId });
  if (!state.tasks[info.id]) {
    addTask(info);
    await loadHistory(info.id, info.state);
  }
  return info.id;
}

/** What the core answers when it was asked to start a race. */
export type StartedRace = {
  /** `null` when fewer than two agents started: one task alone is no race. */
  race: RaceRef | null;
  tasks: TaskInfo[];
  /** The agents that did not start, each with the reason. */
  failed: { agentId: string; agentName: string; message: string }[];
  /** The agents that start when the computer is less busy. Left out by a core that knows no limit. */
  waiting?: { agentId: string; agentName: string }[];
};

/** Takes in the tasks of a race the core has just started, as `createTask` does for one task. */
async function takeIn(started: StartedRace): Promise<StartedRace> {
  for (const info of started.tasks) {
    if (!state.tasks[info.id]) {
      addTask(info);
      await loadHistory(info.id, info.state);
    } else {
      // Only the race is news here: the task's state may have moved on since the core answered.
      setState('tasks', info.id, 'info', 'race', info.race ?? null);
    }
  }
  return started;
}

/**
 * Sends one task text to several agents at once, each in its own copy of the code. With `from`,
 * each starts from that request's or branch's branch, on a branch of its own.
 */
export async function startRace(
  projectId: string,
  agentIds: string[],
  text: string,
  from: StartFrom | null = null,
): Promise<StartedRace> {
  return takeIn(
    await core.request<StartedRace>('race.start', { projectId, agentIds, text, ...(from ? { from } : {}) }),
  );
}

/** Starts a new race with the text and the agents of an earlier one. */
export async function raceAgain(raceId: string): Promise<StartedRace> {
  return takeIn(await core.request<StartedRace>('race.again', { raceId }));
}

/** Sends a message to a task's agent, or, with `chatId`, to the agent of a chat beside the task's own conversation. */
export function sendPrompt(
  taskId: string,
  text: string,
  images: PictureToSend[] = [],
  attached: AttachedToSend[] = [],
  chatId: string | null = null,
) {
  // The conversation shows the message from now on: the core says it only when the agent is awake
  // and the code was looked at, which can take seconds. Whoever sent it may have shown it already.
  const talk = chatId ?? taskId;
  if (!sendingIn(talk)) showSending(talk, { text, pictures: images.length, things: attached.length });
  return core
    .request(chatId ? 'chats.prompt' : 'tasks.prompt', {
      taskId,
      ...(chatId ? { chatId } : {}),
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(attached.length > 0 ? { attached } : {}),
    })
    .catch((error: unknown) => {
      // A message that was refused leaves nothing in the conversation.
      doneSending(talk);
      throw error;
    });
}

/** Where the core serves a file or a text that was sent along with a message. */
export function attachedUrl(taskId: string, id: string): string {
  return `/api/attached/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}`;
}

/** The newest commits a task stands on, its own first: to pick one that goes with a message. */
export function recentCommits(taskId: string, limit = 20) {
  return core.request<{ commits: { hash: string; short: string; subject: string; onBranch: boolean }[] }>(
    'git.recent',
    { taskId, limit },
  );
}

/** Everything a task changed so far, as text to send along with a message. */
export function gitPatch(taskId: string) {
  return core.request<{ text: string; files: number; cut: boolean }>('git.patch', { taskId });
}

/** Where the core serves a picture that was put into a message. */
export function pictureUrl(taskId: string, picture: PictureName): string {
  return `/api/picture/${encodeURIComponent(taskId)}/${encodeURIComponent(picture.id)}`;
}

export function answerPermission(
  taskId: string,
  requestId: string,
  optionId: string | null,
  chatId: string | null = null,
) {
  if (chatId) return core.request('chats.permission', { taskId, chatId, requestId, optionId });
  return core.request('tasks.permission', { taskId, requestId, optionId });
}

export function cancelTurn(taskId: string, chatId: string | null = null) {
  if (chatId) return core.request('chats.cancel', { taskId, chatId });
  return core.request('tasks.cancel', { taskId });
}

/** Changes one setting of a task's running agent, such as its model; with `chatId`, of that chat's agent. */
export async function setTaskOption(taskId: string, optionId: string, value: string, chatId: string | null = null) {
  if (chatId) {
    const result = await core.request<{ config: TaskConfig }>('chats.setOption', { taskId, chatId, optionId, value });
    if (state.chats[chatId]) setState('chats', chatId, 'info', 'config', result.config);
    return;
  }
  const result = await core.request<{ config: TaskConfig }>('tasks.setOption', { taskId, optionId, value });
  if (state.tasks[taskId]) setState('tasks', taskId, 'info', 'config', result.config);
}

/**
 * Hands a task to another agent. The new one is told what was said so far
 * with the user's next message.
 */
export async function switchAgent(taskId: string, agentId: string) {
  const info = await core.request<TaskInfo>('tasks.switchAgent', { taskId, agentId });
  if (state.tasks[taskId]) setState('tasks', taskId, 'info', info);
}

/** One sentence the user wants every agent to keep to. */
export type Rule = { id: string; text: string; from: 'you' | 'edit'; at: number; agents: string[] };

/** Where a rule holds: one project (its id), or all of them. */
export const ALL_PROJECTS = 'all';

export function listRules() {
  return core.request<{ lists: { scope: string; rules: Rule[] }[] }>('rules.list');
}

export function addRule(scope: string, text: string, options: { from?: 'you' | 'edit'; agents?: string[] } = {}) {
  return core.request<{ rule: Rule }>('rules.add', { scope, text, ...options });
}

export function removeRule(scope: string, id: string) {
  return core.request('rules.remove', { scope, id });
}

/** Stops, or starts again, the question "Make this a rule?" for a project. */
export function setRuleOffers(projectId: string, on: boolean) {
  return core.request<{ on: boolean }>('rules.offers', { projectId, on });
}

/** One thing a project is missing, found by looking at its files. */
export type Finding = {
  id: string;
  /** What kind of thing is missing: "no-tests", "pipeline-no-lint", "audit", "sonar-gate", "noticed" and the like. */
  kind: string;
  projectId: string;
  category: 'Security' | 'Quality' | 'Tests' | 'Pipeline' | 'Housekeeping' | 'Noticed';
  title: string;
  detail: string;
  /** What an agent is told when the user presses "Fix". */
  fix: string;
};

/** What of SonarQube is connected, and which of its projects each project is. */
export type SonarStatus = {
  connected: boolean;
  url: string;
  /** When SonarQube was last asked what it found. */
  checkedAt: number | null;
  projects: {
    projectId: string;
    key: string | null;
    /** "file": read from the project's own sonar-project.properties. "set": given by the user. */
    from: 'file' | 'set' | null;
  }[];
};

export type Health = {
  findings: Finding[];
  /** SonarQube, as far as it is connected. */
  sonar: SonarStatus;
  /** How many findings the user chose not to see. */
  ignored: number;
  /** When the package managers were last asked for their audit. */
  auditedAt: number | null;
  /**
   * The checks of each project, with whether each is on, and the set of checks of its site. A project whose files
   * changed since they were read, or were never read, is `reading` in what is kept (`getHealth(true)`), with nothing
   * else but its stamp, until `readHealthProject` gives it.
   */
  projects: {
    projectId: string;
    /** Its files are being read: nothing of it is known yet. */
    reading?: boolean;
    /** The state of the files it was read from, or of the files to read. */
    stamp?: string;
    checks?: { id: string; title: string; command: string; from: string; on: boolean }[];
    site?: SiteSet;
    /** What the editor looks for in the project's files, in place or not. Absent in what was read by an older core. */
    seen?: HealthSeen;
    /** The package manager's audit of the project, as far as it was asked since the project is here. */
    audit?:
      { state: 'notAsked' } | { state: 'noAnswer' } | { state: 'read'; total: number; high: number; critical: number };
    /** The kinds of finding the user ignores in this project. */
    ignored?: string[];
    /** How many of its findings the user ignores. */
    ignoredCount?: number;
  }[];
  /** The crawlers of AI companies a set may name, by the names robots.txt knows them by. */
  crawlers: string[];
  /** The files a page is made of, when a project does not say: what a set starts from. */
  frontend: string[];
};

/** What the editor reads in a project's files for Health, by the names things have there. */
export type HealthSeen = {
  /** The project has a file of code the editor knows (package.json, Cargo.toml, go.mod, pyproject.toml, a Makefile). */
  code: boolean;
  test: { command: string; from: string } | null;
  lint: { command: string; from: string } | null;
  /** Where it lives on GitHub, GitLab or Bitbucket: `owner/name`. */
  host: string | null;
  /** Its pipeline files. `jobs` is counted in files of GitLab and GitHub; `includes`: GitLab brings in more. */
  pipeline: { file: string; jobs: number | null; includes: boolean }[];
  /** The pipeline runs the lint, or the tests, in that job (`null`: outside the jobs it reads). */
  runsLint: { job: string | null } | null;
  runsTests: { job: string | null } | null;
  git: boolean;
  /** Files in git named as secrets are. */
  secrets: string[];
  gitignore: boolean;
  lock: string | null;
  /** A package.json with dependencies: held to a lock file of its own. */
  wantsLock: boolean;
  /** It has a package-lock.json, so npm can audit it. */
  auditable: boolean;
};

/** What is checked of the site of a project, how strictly, and for which of its tasks. */
export type SiteSet = {
  /** The pages that are checked one by one, from the site's own top. */
  routes: string[];
  seo: boolean;
  nojs: boolean;
  indexing: boolean;
  geo: boolean;
  vitals: boolean;
  /** At least this share of a page's text is in the HTML, in percent. `null`: no less than on the base. */
  share: number | null;
  /** By how many percent the largest paint of a page may be slower than the base's. */
  percent: number;
  /** The most a page may shift, and the latest its largest thing may be drawn, in milliseconds. `null`: not asked. */
  cls: number | null;
  lcp: number | null;
  profiles: string[];
  crawlers: string[];
  /** Every task gets the lines. `false`: only a task that changes the frontend. */
  everyTask: boolean;
  /** What the frontend is: patterns of the files a page is made of. */
  frontend: string[];
};

/** Keeps the set of checks of a project's site. Gives it as it was kept, and the lines it comes to. */
export function keepSiteSet(projectId: string, set: SiteSet) {
  return core.request<{ set: SiteSet; lines: string[] }>('health.siteSet', { projectId, set });
}

/**
 * Health. `kept`: at once, from what the core kept of each project's files; a project whose files changed since,
 * or were never read, is `reading`, to be read with `readHealthProject`.
 */
export function getHealth(kept = false) {
  return core.request<Health>('health.get', kept ? { kept: true } : {});
}

/** One project of Health, as it is read now: its column and its findings. */
export type HealthRead = { project: Health['projects'][number]; findings: Finding[] };

/** Reads one project of Health: its files, or what was kept of them while they have not changed. */
export function readHealthProject(projectId: string) {
  return core.request<HealthRead>('health.project', { projectId });
}

/** Asks each project's package manager for its audit. This reaches the network. */
export function auditHealth() {
  return core.request<Health>('health.audit');
}

/** Ignores one finding, or brings every ignored one back when no id is given. */
export function ignoreFinding(id?: string) {
  return core.request('health.ignore', id ? { id } : {});
}

/** Shows one ignored finding again, where it is missing. */
export function showFindingAgain(id: string) {
  return core.request('health.showAgain', { id });
}

export function turnProjectCheck(projectId: string, id: string, on: boolean) {
  return core.request('health.turnCheck', { projectId, id, on });
}

/** What sets an automation off. */
export type AutomationWhen =
  | { kind: 'merged' }
  | { kind: 'requestOpened' }
  | { kind: 'daily'; at: string }
  | { kind: 'weekdays'; at: string }
  | { kind: 'issueLabeled'; label: string };

/** What an automation does. */
export type AutomationThen =
  | { kind: 'cleanUp' }
  | { kind: 'runChecks'; which: 'all' | 'e2e' }
  | { kind: 'startTask'; agentId: string; text: string };

/** Work that starts without the user: "when this happens, do that". */
export type Automation = {
  id: string;
  name: string;
  on: boolean;
  when: AutomationWhen;
  then: AutomationThen;
  /** The projects it is for. Empty means all. */
  projects: string[];
  builtIn: boolean;
  lastRun: number | null;
  lastNote: string | null;
  runsThatDay: number;
  /** What it did, newest first: every run of the last seven days, and the ten newest of any age (at most 200). */
  runs: AutomationRun[];
  /** For one that goes by the clock and is on: when it runs next. Now, when its time has passed today and it has not run. */
  nextRun: number | null;
};

/** One run of an automation, as the core wrote it down. */
export type AutomationRun = {
  at: number;
  /** Done; held back on purpose (files not committed, the processor too busy); or some of it could not be done. */
  outcome: 'done' | 'heldBack' | 'failed';
  note: string;
  /** The tasks it started or acted on. */
  tasks: string[];
  /** Run with "Run now", not by its time or an event. */
  byHand: boolean;
};

export function listAutomations() {
  return core.request<{ automations: Automation[] }>('automations.list');
}

export function turnAutomation(id: string, on: boolean) {
  return core.request('automations.turn', { id, on });
}

export function saveAutomation(automation: {
  id?: string;
  name: string;
  when: AutomationWhen;
  then: AutomationThen;
  projects: string[];
}) {
  return core.request<{ id: string }>('automations.save', automation);
}

export function removeAutomation(id: string) {
  return core.request('automations.remove', { id });
}

/** Starts the task of an automation that goes by the clock now. Its own time stays as it is. */
export function runAutomationNow(id: string) {
  return core.request('automations.runNow', { id });
}

/** What one agent cost and how close it is to its limits. */
export type AgentUsage = AgentDef & {
  /** Open tasks it has, and how many of them it is working on right now. */
  tasks: number;
  working: number;
  today: number;
  week: number;
  total: number;
  /** What the agent itself last said about its limits, as it said it, and when. */
  limit: { at: number; info: Record<string, unknown> } | null;
  /**
   * Its tasks that its limit stopped: the last thing it said in each was that it was refused, and
   * the window has not started again. `resetsAt` is when the last window that refused it does, if it said.
   */
  stopped: StoppedTask[];
  /** What the core does by itself when the agent hits its limit. */
  onLimit: OnLimit;
  /** What that rule did lately, the newest first. */
  ruleDid: RuleDid[];
  /** Its tasks that wait, by the rule, for its limit to reset, and go on by themselves then. */
  waiting: WaitingTask[];
  /** The decided races it ran in, and how many of them it won. */
  racesRun: number;
  racesWon: number;
};

/** A task an agent's limit stopped. */
export type StoppedTask = { taskId: string; title: string; projectId: string; at: number; resetsAt: number | null };

/** When an agent hits its limit: ask the user, hand the task to `to` at once, or wait for the reset. */
export type OnLimit = { then: 'ask' | 'switch' | 'wait'; to: string | null };

/** One thing an agent's rule for its limit did to a task. */
export type RuleDid = {
  at: number;
  taskId: string;
  title: string;
  act: 'handed' | 'waits' | 'went_on' | 'failed';
  to: string | null;
  toName: string | null;
  resetsAt: number | null;
  why: string | null;
};

/** A task that waits for its agent's limit to reset. */
export type WaitingTask = { taskId: string; title: string; projectId: string; resetsAt: number };

export type Budget = { daily: number | null; ask: boolean };

export type UsageSummary = {
  agents: AgentUsage[];
  /** Tasks that cost something today, the dearest first. */
  tasks: {
    taskId: string;
    title: string;
    projectId: string;
    agents: string[];
    /** What each agent that worked on it spent on it today: a task handed over is paid by both. */
    todayBy: Record<string, number>;
    today: number;
    total: number;
    archived: boolean;
  }[];
  today: number;
  currency: string;
  budget: Budget;
};

/** Cost and limits, counted from the start of the user's own day and week. */
export function usageSummary() {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // The week starts on Monday.
  const week = new Date(day);
  week.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return core.request<UsageSummary>('usage.summary', { dayStart: day.getTime(), weekStart: week.getTime() });
}

export function setBudget(change: { daily?: number | null; ask?: boolean }) {
  return core.request<Budget>('usage.budget', change);
}

/** Sets what is done by itself when an agent hits its limit. */
export function setOnLimit(agentId: string, rule: OnLimit) {
  return core.request<OnLimit>('usage.onLimit', { agentId, then: rule.then, to: rule.to });
}

export function stopAgent(taskId: string) {
  return core.request('tasks.stopAgent', { taskId });
}

export function archiveTask(taskId: string) {
  return core.request('tasks.archive', { taskId });
}

/**
 * How many times each task was moved to another folder in this window. The task screen is drawn
 * anew when the number changes: its files, changes and terminals are of the new folder.
 */
const [movedTimes, setMovedTimes] = createSignal<Record<string, number>>({});
export const timesMoved = (taskId: string) => movedTimes()[taskId] ?? 0;

/**
 * Moves a task to the folder of another project. `tell`: the agent is told at once and goes on
 * there. `discard`: what was done in the old folder (its working copy and branch) is thrown away.
 */
export async function moveTask(taskId: string, projectId: string, tell: boolean, discard: boolean) {
  const info = await core.request<TaskInfo>('tasks.move', { taskId, projectId, tell, discard });
  if (state.tasks[info.id]) setState('tasks', info.id, 'info', info);
  return info;
}

/** A task that was finished: archived after the editor merged its request. It is gone from the lists; Home still says it was done. */
export type Finished = {
  id: string;
  projectId: string;
  title: string;
  agentId: string;
  issue?: TaskIssue | null;
  archivedAt: number;
  /** When its request was merged from the editor. */
  mergedAt: number;
  /** What was merged, as the conversation says it: "pull request 128", "merge request 48". */
  request: string;
};

/** The tasks finished at `since` or later, the latest first. */
export async function finishedSince(since: number): Promise<Finished[]> {
  return (await core.request<{ tasks: Finished[] }>('tasks.finished', { since })).tasks;
}

/** Where a task that is opened by hand works. */
export type Place =
  | { place: 'folder' }
  /** A working copy of its own on a new branch; without a name the branch is named after the task. */
  | { place: 'branch'; branch?: string }
  /** A working copy the project has already, by its folder. */
  | { place: 'worktree'; path: string };

/** Where the work of a project can be done by hand. */
export type Places = {
  /** Whether the project's folder is a git repository with commits. */
  git: boolean;
  /** The branch the project's folder is on. */
  branch: string | null;
  /** The working copies the project has besides its folder and those of the editor's own tasks. */
  worktrees: { path: string; branch: string | null }[];
};

export function placesOf(projectId: string) {
  return core.request<Places>('projects.places', { projectId });
}

/**
 * Opens a task to be worked on by hand: no agent is started and nothing is sent to a model.
 * Returns the task's id. A place that is open by hand already gives the task that is there.
 */
export async function openByHand(projectId: string, title: string, where: Place): Promise<string> {
  const info = await core.request<TaskInfo>('tasks.open', { projectId, title, ...where });
  if (!state.tasks[info.id]) {
    addTask(info);
    await loadHistory(info.id, info.state);
  }
  return info.id;
}

/** Tells the core how far the user has read in a task. */
export function markSeen(taskId: string, seq: number) {
  return core.request('tasks.seen', { taskId, seq });
}

export type FileEntry = { name: string; path: string; isDir: boolean };

export function listFiles(taskId: string, path: string) {
  return core.request<{ entries: FileEntry[] }>('files.list', { taskId, path });
}

/**
 * Says that this window shows the files of a task, with these folders open in its tree. From then
 * on the core tells what happens in the task's folder from outside the editor (`files.disk`).
 * Said again whenever other folders are open, and after the connection came back.
 */
export function watchFiles(taskId: string, folders: string[]) {
  return core.request('files.watch', { taskId, folders });
}

/** Says that this window no longer shows the files of a task. */
export function unwatchFiles(taskId: string) {
  return core.request('files.unwatch', { taskId });
}

export type FileText = { path: string; text: string; size: number; version: string };

/** Reads a file and says which of its lines are waiting for review. */
export function readFile(taskId: string, path: string) {
  return core.request<{ file: FileText; review: FileReview }>('files.read', { taskId, path });
}

/** A file's text, for a look at it beside the search over everything. Unlike opening it, this credits nobody with its lines. */
export function peekFile(taskId: string, path: string) {
  return core.request<{ file: FileText }>('files.peek', { taskId, path });
}

/**
 * Saves a file. `version` is the one the text was loaded with: if the file
 * changed on disk since, the core refuses instead of overwriting it.
 */
export function writeFile(taskId: string, path: string, text: string, version: string | null) {
  return core.request<{ file: FileText; review: FileReview }>('files.write', { taskId, path, text, version });
}

/**
 * Makes a file or a folder in a task. Returns its path.
 *
 * A file starts with what its place says (a Java or Kotlin file with its package and class) and is
 * empty otherwise. `withInit`: the folder is a package of Python and gets its `__init__.py`.
 */
export async function createFile(taskId: string, path: string, folder: boolean, withInit = false): Promise<string> {
  return (await core.request<{ path: string }>('files.create', { taskId, path, folder, withInit })).path;
}

/** Renames or moves a file or folder. Returns every file that moved. */
export function renameFile(taskId: string, from: string, to: string) {
  return core.request<{ moved: { from: string; to: string }[]; to: string }>('files.rename', { taskId, from, to });
}

/** Deletes a file or folder. It is kept by the editor and can be put back with `restoreFile`. */
export function deleteFile(taskId: string, path: string) {
  return core.request<{ files: string[]; keptAs: string }>('files.delete', { taskId, path });
}

export function restoreFile(taskId: string, keptAs: string) {
  return core.request<{ path: string; files: string[] }>('files.restore', { taskId, keptAs });
}

export function keepFile(taskId: string, path: string) {
  return core.request<{ review: FileReview }>('review.keep', { taskId, path });
}

export function undoFile(taskId: string, path: string) {
  return core.request<{ review: FileReview }>('review.undo', { taskId, path });
}

export type FileHit = { path: string; positions: number[] };
export type TextHit = { path: string; line: number; column: number; length: number; text: string };
export type ChatHit = {
  taskId: string;
  who: 'you' | 'agent';
  at: number;
  column: number;
  length: number;
  text: string;
};

export function searchFiles(taskId: string, query: string, limit = 20) {
  return core.request<{ hits: FileHit[] }>('search.files', { taskId, query, limit });
}

export function searchText(taskId: string, query: string, limit = 100) {
  return core.request<{ hits: TextHit[] }>('search.text', { taskId, query, limit });
}

export function searchChats(query: string, limit = 20) {
  return core.request<{ hits: ChatHit[] }>('search.chats', { query, limit });
}

/** A file that differs from the last commit. */
export type GitFile = {
  path: string;
  kind: 'modified' | 'added' | 'deleted';
  added: number;
  removed: number;
  binary: boolean;
  /** How many separate changes the file has; each can be committed or reverted on its own. */
  changes: number;
  /** A merge left the file with both sides in it. Not there for a file without a conflict. */
  conflict?: boolean;
};

export type GitCommit = {
  hash: string;
  short: string;
  subject: string;
  author: string;
  at: number;
  pushed: boolean;
  /** How many files it changed (a merge: against the branch it was merged into). */
  files?: number;
};

export type GitState = {
  branch: string | null;
  base: string | null;
  baseAhead: number;
  remote: string | null;
  /** Where that remote is, without a name or password. */
  remoteAddress?: string | null;
  /** True before the first commit of a repository. */
  noCommits?: boolean;
  notPushed: number;
  files: GitFile[];
  commits: GitCommit[];
};

export type DiffLine = { kind: 'context' | 'add' | 'remove'; oldNo: number | null; newNo: number | null; text: string };
export type DiffHunk = {
  index: number;
  fromLine: number;
  toLine: number;
  lines: DiffLine[];
  who: 'agent' | 'you' | 'both' | null;
};
export type FileDiff = {
  path: string;
  kind: GitFile['kind'];
  binary: boolean;
  added: number;
  removed: number;
  hunks: DiffHunk[];
};

/** What of one file goes into a commit: all of it (`changes` left out) or some of its changes. */
export type Pick = { path: string; changes?: number[] };

export function gitState(taskId: string) {
  return core.request<GitState>('git.state', { taskId });
}

export function gitDiff(taskId: string, path: string) {
  return core.request<FileDiff>('git.diff', { taskId, path });
}

/**
 * A stretch of a task's life to compare over: since the user last left
 * ("visit"), since the task's branch started ("branch"), or from now back to
 * a checkpoint ("checkpoint:<n>": what rewinding to it would change).
 */
/**
 * What two moments a comparison is between: since the last visit, the whole branch, the commits
 * that are not pushed, what the remote holds, what a rewind to a checkpoint would change, or what
 * changed from one checkpoint to a later one ("between:<a>:<b>").
 */
export type Span = 'visit' | 'branch' | 'ahead' | 'pushed' | `checkpoint:${number}` | `between:${number}:${number}`;

/** A changed file over a span. `yours` says it holds lines the user wrote, which a rewind can keep. */
export type SpanFile = GitFile & { yours: boolean };

export function gitFiles(taskId: string, from: Span) {
  return core.request<{ files: SpanFile[] }>('git.files', { taskId, from });
}

export function gitDiffOver(taskId: string, path: string, from: Span) {
  return core.request<FileDiff>('git.diff', { taskId, path, from });
}

/** The files of a task as they were at one moment. */
export type Checkpoint = {
  n: number;
  at: number;
  kind: 'start' | 'message' | 'edit' | 'rewind';
  label: string;
  /** The number of the last event of the task before this point: where it stands in the conversation. */
  seq: number;
  /** Whose work came after this point, up to the next one. */
  who: 'agent' | 'you';
  files: number;
  added: number;
  removed: number;
  paths: string[];
  sameAsNow: boolean;
};

export function listCheckpoints(taskId: string) {
  return core.request<{ checkpoints: Checkpoint[]; git: boolean }>('checkpoints.list', { taskId });
}

export function rewindTo(taskId: string, n: number, options: { keepMine: boolean; dropMessages: boolean }) {
  return core.request<{ files: number; kept: string[]; undo: number }>('checkpoints.rewind', {
    taskId,
    n,
    ...options,
  });
}

/** One thing that happened in a task while the user was away. */
export type SinceLine = { who: 'agent' | 'you' | 'host'; text: string; at?: number; short?: string };

/** Where the user stopped in a task and what happened after they left it. */
export type Since = {
  leftAt: number;
  awayMs: number;
  stopped: string | null;
  happened: SinceLine[];
  /** The first lines of the agent's last message. */
  lastWords: string | null;
  files: GitFile[];
  /** Whether the code can be compared with how it was when the user left. */
  canCompare: boolean;
  /** Nothing happened and no file changed. */
  quiet: boolean;
};

export function taskSince(taskId: string) {
  return core.request<Since | null>('tasks.since', { taskId });
}

export function taskLeft(taskId: string) {
  return core.request('tasks.left', { taskId });
}

export function gitCommit(taskId: string, message: string, picks: Pick[], options: { amend: boolean; push: boolean }) {
  return core.request<GitState>('git.commit', { taskId, message, picks, ...options });
}

export function gitPush(taskId: string) {
  return core.request('git.push', { taskId });
}

export function gitUpdate(taskId: string) {
  return core.request('git.update', { taskId });
}

export function gitUndoCommit(taskId: string, hash: string) {
  return core.request('git.undoCommit', { taskId, hash });
}

export function gitRevertCommit(taskId: string, hash: string) {
  return core.request('git.revertCommit', { taskId, hash });
}

/** Puts a file, or one change of it, back as it is in the last commit. */
export function gitRevert(taskId: string, path: string, change?: number) {
  return core.request('git.revert', { taskId, path, change });
}

// ----- services: code hosts, trackers, Docker -----

/** Whether a command-line tool is there and signed in (for Docker: whether its engine runs). */
export type ToolState = { installed: boolean; signedIn: boolean; hint: string | null };
export type Integrations = {
  github: ToolState;
  gitlab: ToolState;
  /** `readOnly`: Linear has refused to change anything with the key kept here, so issues are not moved. */
  linear: { hasKey: boolean; readOnly?: boolean };
  /** `url`: where the Jira is that is connected. */
  jira: { connected: boolean; url: string | null };
  /** `url`: where the Bitbucket is that is connected; `name`: whose token it is. */
  bitbucket: { connected: boolean; url: string | null; name: string | null };
  docker: ToolState;
};

export type Issue = {
  key: string;
  id: string;
  title: string;
  url: string;
  state: string;
  body: string;
  labels: string[];
  assignee: string | null;
  updatedAt: number;
  /** The open task that works on this issue, if there is one. */
  taskId: string | null;
  /** What kind of state it is in, where the tracker says: "triage", "backlog", "unstarted" or "started", as Linear has them. */
  stateType?: string;
  /** The cycle it is planned for, where the tracker has cycles and it is in one. Times in milliseconds. */
  cycle?: IssueCycle | null;
  /** The project it belongs to, where the tracker has projects (Linear and Jira). */
  project?: string | null;
  /** How urgent it is, as Linear numbers it: 1 urgent, 2 high, 3 medium, 4 low, 0 none set. */
  priority?: number;
  /** The tracker's word for it: "Urgent", "High", "Medium", "Low", "No priority". */
  priorityLabel?: string;
};

/** A cycle of Linear: a stretch of days a team plans its work for. */
export type IssueCycle = { number: number; name: string; startsAt: number; endsAt: number };

export type ProjectIssues = {
  projectId: string;
  source: Tracker | 'none';
  label: string;
  linearTeam: string | null;
  /** The key of the project of Jira the issues come from. A project has this, or a Linear team, or neither. */
  jiraProject: string | null;
  issues: Issue[];
  problem: string | null;
  /** Where its code is, wherever its issues are; `null` on none of the hosts the editor knows. */
  host: CodeHost | null;
  /** How a request of this project's repository is called in two letters: "PR", "MR", or `null` without a host. */
  requestShort: 'PR' | 'MR' | null;
};

export function integrationsStatus() {
  return core.request<Integrations>('integrations.status');
}

export function setLinearKey(key: string | null) {
  return core.request('integrations.setLinearKey', { key });
}

export function setLinearTeam(projectId: string, team: string | null) {
  return core.request('integrations.setLinearTeam', { projectId, team });
}

/**
 * Connects a Jira: its address, the e-mail of the account (for Jira Cloud) and a token. Refused, with
 * the reason, when Jira does not take them; nothing is kept then.
 */
export function connectJira(typed: { url: string; email: string; token: string }) {
  return core.request<{ name: string | null; site: string }>('integrations.connectJira', typed);
}

export function forgetJira() {
  return core.request('integrations.forgetJira');
}

/**
 * Connects a Bitbucket: its address, the e-mail of the account (for Bitbucket Cloud) and a token.
 * Refused, with the reason, when Bitbucket does not take them; nothing is kept then.
 */
export function connectBitbucket(typed: { url: string; email: string; token: string }) {
  return core.request<Integrations['bitbucket']>('integrations.connectBitbucket', typed);
}

export function forgetBitbucket() {
  return core.request('integrations.forgetBitbucket');
}

export function setJiraProject(projectId: string, key: string | null) {
  return core.request('integrations.setJiraProject', { projectId, key });
}

/** The issues of a tracker assigned to whoever its key belongs to; `null` when it is not connected. */
export type MineIssues = { issues: (Issue & { projectId: string | null })[]; problem: string | null } | null;

export function listIssues() {
  return core.request<{ projects: ProjectIssues[]; linear: MineIssues; jira: MineIssues }>('issues.list');
}

/** Who the Linear key belongs to, in which workspace, and the teams there. */
export type LinearAccount = { name: string | null; workspace: string | null; teams: { key: string; name: string }[] };

export function linearAccount() {
  return core.request<LinearAccount>('integrations.linearAccount');
}

/** Who the Jira token belongs to, where that Jira is, and the projects they see there. */
export type JiraAccount = { name: string | null; site: string; projects: { key: string; name: string }[] };

export function jiraAccount() {
  return core.request<JiraAccount>('integrations.jiraAccount');
}

/**
 * Starts a task for an issue. Returns the new task's id. An issue of the user's own in Linear or Jira
 * (`source` says which) may be started in any project, whatever tracker the project uses.
 */
export async function startIssue(
  projectId: string,
  key: string,
  agentId: string,
  source?: OwnTracker,
  /** The number of an open request the issue points at: the task goes on with its branch instead of a new one. */
  request?: number,
  /** What was picked for the task ahead of its agent: its model and the rest the agent offers to set. */
  options: Record<string, string> = {},
): Promise<string> {
  const info = await core.request<TaskInfo>('issues.start', {
    projectId,
    key,
    agentId,
    options,
    ...(source ? { source } : {}),
    ...(request ? { request } : {}),
  });
  if (!state.tasks[info.id]) {
    addTask(info);
    await loadHistory(info.id, info.state);
  }
  return info.id;
}

/**
 * Lets a task go of its issue (#123): the task, its conversation and its folder stay, and the issue
 * can be started anew.
 */
export async function unlinkIssue(taskId: string): Promise<void> {
  const info = await core.request<TaskInfo>('issues.unlink', { taskId });
  if (state.tasks[info.id]) setState('tasks', info.id, 'info', info);
}

/** An open request an issue points at, with the branches it joins: work under way that a task can go on with. */
export type IssueRequest = {
  number: number;
  /** How people call it: "PR #128", "MR !48". */
  name: string;
  title: string;
  url: string;
  draft: boolean;
  /** The branch the work is on. */
  branch: string;
  /** The branch it is to be merged into. */
  base: string;
};

/**
 * The open requests of the project's repository that are attached to an issue in its tracker.
 * Empty when there are none, which is the usual case.
 */
export async function issueRequests(projectId: string, key: string, source?: OwnTracker): Promise<IssueRequest[]> {
  const found = await core.request<{ requests: IssueRequest[] }>('issues.requests', {
    projectId,
    key,
    ...(source ? { source } : {}),
  });
  return found.requests;
}

/**
 * The open requests of the issue a task works on that are on another branch than the task:
 * work on the issue that is under way, which the task is not on. Empty for a task without an issue.
 */
export async function taskIssueRequests(taskId: string): Promise<IssueRequest[]> {
  return (await core.request<{ requests: IssueRequest[] }>('mr.ofIssue', { taskId })).requests;
}

/**
 * Takes a task over to the branch of an open request of its issue. Refused, with the reason,
 * while something would be lost by it: files that are not committed, commits of the task's own.
 */
export function joinRequest(taskId: string, number: number) {
  return core.request<TaskInfo>('mr.join', { taskId, number });
}

export type Checks = {
  state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed';
  passed: number;
  failed: number;
  pending: number;
};

/** A pull request or merge request. */
export type MergeRequest = {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  mergeable: boolean | null;
  checks: Checks;
  review: 'approved' | 'changes_requested' | 'review_required' | 'none';
};

export type RequestInfo = {
  host: { kind: CodeHost; name: string; word: string; slug: string } | null;
  request: MergeRequest | null;
  ready?: boolean;
  defaults?: { title: string; body: string; base: string | null };
  /** Set when the request was asked to merge by itself: what to do at the merge. */
  auto?: { squash: boolean; deleteBranch: boolean; archive: boolean } | null;
};

/** What a reviewer wrote about a line, and nobody has settled yet. */
export type ReviewComment = {
  id: string;
  author: string;
  /** When it was written, in milliseconds. 0 when the host does not say. */
  at: number;
  path: string | null;
  line: number | null;
  body: string;
  url: string;
};

export function requestComments(taskId: string) {
  return core.request<{ comments: ReviewComment[] }>('mr.comments', { taskId });
}

export function replyToComment(taskId: string, commentId: string, body: string) {
  return core.request('mr.reply', { taskId, commentId, body });
}

/** Asks for the request to merge by itself once everything is green, or takes that back. */
export function setAutoMerge(
  taskId: string,
  on: boolean,
  options: { squash: boolean; deleteBranch: boolean; archive: boolean },
) {
  return core.request('mr.auto', { taskId, on, ...options });
}

/** Lines of a task that another open task of the same project changes too. */
export type Overlap = {
  /** Stays the same for as long as the overlap does; names it when it is waved away. */
  mark: string;
  path: string;
  line: number;
  mine: string[];
  theirs: string[];
  before: string[];
  theirLine: number;
  task: { id: string; title: string; agentId: string };
};

export function listOverlaps(taskId: string) {
  return core.request<{ overlaps: Overlap[] }>('overlaps.list', { taskId });
}

export function dismissOverlap(taskId: string, mark: string) {
  return core.request('overlaps.dismiss', { taskId, mark });
}

export function getRequest(taskId: string, fresh = false) {
  return core.request<RequestInfo>('mr.get', { taskId, fresh });
}

export function createRequest(taskId: string, title: string, body: string) {
  return core.request<{ request: MergeRequest }>('mr.create', { taskId, title, body });
}

export function mergeRequest(taskId: string, options: { squash: boolean; deleteBranch: boolean; archive: boolean }) {
  return core.request<{ request: MergeRequest }>('mr.merge', { taskId, ...options });
}

/** Who approved a task's request, and what the signed-in user may do about it. */
export type Approval = {
  by: string[];
  mine: boolean;
  canApprove: boolean;
  /** GitLab only: GitHub takes an approval back on its own page. */
  canTakeBack: boolean;
};

/** `null` while the task has no open request. */
export function requestApproval(taskId: string) {
  return core.request<{ approval: Approval | null }>('mr.approval', { taskId });
}

/** Approves a task's request in the user's name, or takes that approval back. */
export function approveRequest(taskId: string, approve: boolean) {
  return core.request('mr.approve', { taskId, approve });
}

/** Takes a task's request out of draft (`ready`), or puts it back into draft. */
export function setRequestReady(taskId: string, ready: boolean) {
  return core.request<{ request: MergeRequest }>('mr.ready', { taskId, ready });
}

export function requestsOverview() {
  return core.request<{ requests: { taskId: string; ready: boolean; request: MergeRequest }[] }>('mr.overview');
}

/** Removes a merged task's working copy and branch and takes it off the lists. */
export function cleanUpTask(taskId: string) {
  return core.request('tasks.cleanUp', { taskId });
}

export type RunService = {
  name: string;
  kind: 'command' | 'docker';
  runs: string;
  state: 'stopped' | 'starting' | 'running' | 'failed' | 'exited';
  address: string | null;
  note: string | null;
  termId: number | null;
  /** False for a database or a cache: its address is not a page to open. */
  web: boolean;
  /** Whether the chosen profile starts it. */
  inProfile: boolean;
  /** How many workers answer for it and what it may use, where its command and the compose file say. */
  given?: RunGiven | null;
};

/** What a service is given to work with. A number that is not known is null. */
export type RunGiven = {
  workers: number | null;
  /** Where the number of workers is from, in a few words. */
  workersFrom: string | null;
  /** The most of the processor it may use, in processors, when it has a limit of its own. */
  cpus: number | null;
  /** The most memory it may use, in bytes, when it has a limit of its own. */
  memory: number | null;
};

export type RunState = {
  services: RunService[];
  composeFile: string | null;
  composeProject: string;
  dockerReady: boolean;
  dockerHint: string | null;
  problem: string | null;
  /** The project's launch profiles, "Full stack" first. */
  profiles: RunProfile[];
  /** The profile "Start all" starts. */
  profile: string;
  /** Null for a project without a package.json. */
  dependencies: RunDependencies | null;
  databases: RunDatabase[];
  /** Whether what is started is started to send traces, where to, and what could not be. */
  trace: { on: boolean; to: string | null; notes: string[]; sampler?: boolean };
  /** The base of one of the services, when the editor runs it. */
  base?: RunBase | null;
  /** Why the rest is not started yet, while the project's snapshot is put into this task's new database. */
  filling?: string | null;
};

/** The base of a service: the same service at the commit the task's branch started from, run by the editor. */
export type RunBase = {
  /** The service it is the base of. */
  name: string;
  state: 'starting' | 'running' | 'failed';
  address: string | null;
  /** The branch it is the task's start on, and the commit, short. */
  branch: string;
  commit: string;
  note: string | null;
  termId: number | null;
};

/** Starts the base of a service of the task, on a port of its own. */
export function runStartBase(taskId: string, service: string) {
  return core.request<RunState>('run.startBase', { taskId, service });
}

/** Stops the base the editor runs for the task. */
export function runStopBase(taskId: string) {
  return core.request<RunState>('run.stopBase', { taskId });
}

/** Switches on or off that a Python service the task starts has the editor's sampler in it. A restart takes it up. */
export function runSampler(taskId: string, on: boolean) {
  return core.request<RunState>('run.sampler', { taskId, on });
}

/** Switches on or off that what the task starts sends traces to the editor. A restart takes it up. */
export function runTrace(taskId: string, on: boolean) {
  return core.request<RunState>('run.trace', { taskId, on });
}

export function runState(taskId: string) {
  return core.request<RunState>('run.state', { taskId });
}

export function runStart(taskId: string, service?: string) {
  return core.request<RunState>('run.start', { taskId, service });
}

export function runStop(taskId: string, service?: string) {
  return core.request<RunState>('run.stop', { taskId, service });
}

export function runLogs(taskId: string, service: string) {
  return core.request<{ termId: number }>('run.logs', { taskId, service });
}

// ----- the Map view -----

/** What a map is centred on: a changed file (`symbol` is null) or one changed definition in it. */
export type MapCenter = { path: string; symbol: string | null; label: string; line: number };

/** A line of a file. */
export type MapPlace = { path: string; line: number };

/**
 * Something a file defines. `kind` is a plain word: "function", "const", "class", "route" and so on.
 * `yours`: the user wrote lines of it that are not committed. `failing`: tests that fail inside
 * it, by place in `CodeMap.failing`.
 */
export type MapDef = {
  name: string;
  kind: string;
  line: number;
  end: number;
  changed: boolean;
  yours: boolean;
  failing: number[];
};

/**
 * A file of the tree. `language` is null for a kind of file the map does not read: it has no details.
 * `added` and `removed` are the lines git counts (null when it does not). `failing`: tests of it, or
 * whose runner names a line of it; `covering`: failing tests of a file of tests that imports it.
 */
export type MapFile = {
  path: string;
  changed: boolean;
  language: string | null;
  defs: MapDef[];
  tests: number;
  new: boolean;
  added: number | null;
  removed: number | null;
  yours: boolean;
  failing: number[];
  covering: number[];
};

/** One box of a picture. `layer` counts steps from the centre; before it is negative. */
export type MapNode = {
  id: string;
  label: string;
  kind: 'file' | 'function' | 'package' | 'other';
  /** Where a click leads. For a package or a call the map cannot place: the line that names it. */
  path: string | null;
  line: number | null;
  changed: boolean;
  layer: number;
  title: string;
  /** For something a file defines: its kind, as a plain word. */
  defKind: string | null;
  new: boolean;
  added: number | null;
  removed: number | null;
  yours: boolean;
  failing: number[];
  covering: number[];
  /** Dependencies: what the file that imports takes from the other, by name. */
  names: string[];
  /** The line of the import, or of the call, that ties it to the box it stands beside. */
  via: MapPlace | null;
  /** Calls: the lines around the call, as the file has them now. */
  code: { line: number; text: string }[];
};

export type MapGraph = { nodes: MapNode[]; edges: { from: string; to: string }[]; hidden: number };

/** A test that failed in one of the task's checks, at its place in its file of tests. */
export type MapFailing = {
  test: string;
  message: string;
  path: string;
  line: number;
  check: string;
  checkTitle: string;
};

/** A package from outside the project that changed files import: what they take, who, and the first import. */
export type MapPackage = { name: string; names: string[]; users: string[]; via: MapPlace };

export type CodeMap = {
  center: MapCenter | null;
  centers: MapCenter[];
  tree: MapFile[];
  deps: MapGraph;
  calls: MapGraph;
  notes: string[];
  failing: MapFailing[];
  packages: MapPackage[];
  /** Whether git can tell what is committed. */
  commits: boolean;
};

/** Reads the map of a task. The core works it out from the files; no agent is asked. */
export function getMap(taskId: string, center?: { path: string; symbol: string | null } | null) {
  return core.request<CodeMap>('map.get', { taskId, center: center ?? undefined });
}

/**
 * What the map knows of the place a step of a flow names: its file here (`here`), or in another
 * open project (`project`); the definition its line is in; whether the task changed it; tests that
 * fail there; whether the file was written after the flow was drawn (`since`).
 */
export type MapStepFacts = {
  path: string;
  here: boolean;
  project: string | null;
  def: MapDef | null;
  changed: boolean;
  new: boolean;
  yours: boolean;
  since: boolean;
  failing: number[];
};

/** Reads what the map knows of the places the steps of a flow name. `since`: when the flow was drawn. */
export function getMapSteps(taskId: string, steps: MapPlace[], since: number) {
  return core.request<{ steps: MapStepFacts[]; failing: MapFailing[] }>('map.steps', { taskId, steps, since });
}

// ----- the search over everything: commits, and every other task -----

/** A commit as the search lists it. `onBranch` is true for a commit of the task's own branch. */
export type CommitHit = {
  hash: string;
  short: string;
  subject: string;
  author: string;
  at: number;
  onBranch: boolean;
};

/** Commits of a task's branch and of its project whose first line holds `query`, or whose id starts with it. */
export function searchCommits(taskId: string, query: string, limit = 20) {
  return core.request<{ hits: CommitHit[] }>('search.commits', { taskId, query, limit });
}

/** A file, or a line, found in a task other than the one on screen. */
export type FileHitIn = FileHit & { taskId: string; projectId: string };
export type TextHitIn = TextHit & { taskId: string; projectId: string };

/**
 * Files of every open task but `here`, the task on screen, which is searched by
 * itself. The core answers this apart from its other answers, so it may come later.
 */
export function searchFilesEverywhere(query: string, here: string | undefined, limit = 50) {
  return core.request<{ hits: FileHitIn[] }>('everywhere.files', { query, limit, ...(here ? { taskId: here } : {}) });
}

/** Lines of every open task but `here` that hold `query`. */
export function searchTextEverywhere(query: string, here: string | undefined, limit = 100) {
  return core.request<{ hits: TextHitIn[] }>('everywhere.text', { query, limit, ...(here ? { taskId: here } : {}) });
}

/** One commit in full: what it says and which files it changed. */
export type ShownCommit = CommitHit & { body: string; files: GitFile[] };

export function gitShow(taskId: string, hash: string) {
  return core.request<ShownCommit>('git.show', { taskId, hash });
}

/** What one commit changed in one file. Nobody is named as the writer of its lines. */
export function gitShowFile(taskId: string, hash: string, path: string) {
  return core.request<FileDiff>('git.show', { taskId, hash, path });
}

// ----- the terminals of a task -----

/** A terminal as the core lists it. A shell has a number; what the Run tab starts has none. */
export type TermInfo = {
  termId: number;
  taskId: string;
  title: string;
  purpose: string;
  number: number | null;
  /** The command that has been running in a shell for a moment. */
  running: string | null;
};

export function listTerminals(taskId: string) {
  return core.request<{ terminals: TermInfo[] }>('terminal.list', { taskId });
}

/**
 * Closes a terminal. A shell with a command still running in it is closed only
 * with `force`; without it the core answers with that command and leaves the shell be.
 */
export function closeTerminal(termId: number, force = false) {
  return core.request<{ closed: boolean; running?: string }>('terminal.close', { termId, force });
}

// ----- settings -----

/** Reads the agents again: Settings changed a command, added or removed an agent, or picked another default. */
export async function reloadAgents() {
  setState('agents', reconcile(await core.request<AgentDef[]>('agents.list'), { key: 'id' }));
}

/** The agent a new task starts with: the one picked in Settings, else the first that is installed. */
export function defaultAgentId(): string {
  const installed = state.agents.filter((agent) => agent.available);
  return (installed.find((agent) => agent.isDefault) ?? installed[0])?.id ?? '';
}

// ----- the Run tab: profiles, the task's environment, packages, databases, what is used -----

/** Commands and services that start together. "Full stack" is built in: everything the project's files name. */
export type RunProfile = { name: string; services: string[]; builtIn: boolean };

export type RunDependencies = {
  /** What installs the packages, such as `npm ci`. */
  command: string;
  lockFile: string | null;
  /** "none" when package.json names no packages. */
  state: 'none' | 'missing' | 'stale' | 'installing' | 'failed' | 'installed';
  installedAt: number | null;
  note: string | null;
  termId: number | null;
};

/** A database among the Docker services. `own` is false for a volume the compose file names itself. */
export type RunDatabase = { name: string; image: string; volumes: { name: string; own: boolean }[]; seed: boolean };

/** One value of a task's environment. A secret's `value` is masked by the core; the whole value never gets here. */
export type EnvValue = {
  name: string;
  value: string;
  secret: boolean;
  /** Set for this task only. */
  own: boolean;
  /** What the project's own file says, and which file. Null for a name only this task has. */
  project: { value: string; from: string } | null;
};

export type TaskEnv = {
  files: string[];
  values: EnvValue[];
  own: number;
  /** What the project's example names and nothing here gives a value. */
  missing?: string[];
};

/** Something another task has running. */
export type RunOther = {
  taskId: string;
  title: string;
  /** Its agent is at work or waits for an answer. */
  inUse: boolean;
  idleSince: number | null;
  /** In bytes; null where neither Docker nor the system gave a number. */
  memory: number | null;
  running: string[];
};

export type RunResources = {
  /** What there is to share: the processors of this computer, and what Docker has for all its containers. */
  has?: { computer: { cpus: number | null }; docker: { cpus: number; memory: number } | null };
  /** Memory by service of this task, in bytes. */
  memory: Record<string, number>;
  others: RunOther[];
  othersMemory: number | null;
  /** Finished tasks whose containers and volumes are still there. */
  leftovers: number;
  /** Only in an answer that was asked for it. Null when Docker could not say. */
  disk?: { images: number | null; volumes: number; tasks: number } | null;
  /** The size of each volume of this task, in bytes. Comes with `disk`. */
  volumes?: Record<string, number>;
};

/** Stops and starts again one service, or the chosen profile. */
export function runRestart(taskId: string, service?: string) {
  return core.request<RunState>('run.restart', { taskId, service });
}

/** Opens a terminal inside a service's container. */
export function runShell(taskId: string, service: string) {
  return core.request<{ termId: number }>('run.shell', { taskId, service });
}

export function runPickProfile(taskId: string, name: string) {
  return core.request<RunState>('run.profile', { taskId, name });
}

/** Keeps a profile for the project; `was` names the one it replaces. */
export function runSaveProfile(taskId: string, name: string, services: string[], was?: string) {
  return core.request<RunState>('run.saveProfile', { taskId, name, services, was });
}

export function runRemoveProfile(taskId: string, name: string) {
  return core.request<RunState>('run.removeProfile', { taskId, name });
}

export function envGet(taskId: string) {
  return core.request<TaskEnv>('env.get', { taskId });
}

/** Sets a value for this task only; `null` takes the task's own value away. */
export function envSet(taskId: string, name: string, value: string | null) {
  return core.request<TaskEnv>('env.set', { taskId, name, value });
}

export function depsInstall(taskId: string) {
  return core.request<RunState>('deps.install', { taskId });
}

/** Throws away what a database of the task holds and starts it again if it was running. */
export function dbReset(taskId: string, service: string) {
  return core.request<RunState>('db.reset', { taskId, service });
}

/** What running things use. Docker is asked about its disk only with `disk`: that question is slow. */
export function resourcesGet(taskId: string, disk: boolean) {
  return core.request<RunResources>('resources.get', { taskId, disk });
}

/** Stops what idle tasks run and removes what finished tasks left in Docker. */
export function resourcesCleanUp(taskId: string) {
  return core.request<{ stopped: number; removed: number }>('resources.cleanUp', { taskId });
}
