/** A conversation an agent had on this computer, as the core lists it. */
export type Conversation = {
  /** The agent it was had with: "claude", "codex" or "gemini". */
  agent: string;
  /** The name the agent gave the session. */
  id: string;
  /** The first thing the user said in it. */
  title: string;
  startedAt: number;
  lastAt: number;
  /** The folder it worked in, and whether that folder is still there. */
  cwd: string;
  folderThere: boolean;
  /** The branch it ended on, when the agent noted it. */
  branch: string | null;
  /** The open task it is, when it is one. */
  taskId: string | null;
  taskTitle: string | null;
  /** The project whose folder it worked in. */
  projectId: string | null;
};

/** What one agent keeps here: how many conversations, or why they could not be read. */
export type Source = { agent: string; name: string; found: number; problem: string | null };

/** A folder conversations worked in that is no project yet. */
export type OtherFolder = { folder: string; count: number; lastAt: number; agents: string[] };

export type Listing = {
  /** The home folder, for paths to be shown from it. */
  home: string | null;
  sources: Source[];
  conversations: Conversation[];
  others: OtherFolder[];
};

/** A tool call of a conversation, and what it came to. */
export type Step = {
  /** The tool, as the agent calls it. */
  tool: string;
  /** The command, the file, or what the call is called. */
  what: string;
  kind: string;
  failed: boolean;
  added: number | null;
  removed: number | null;
  passed: boolean | null;
  code: number | null;
};

/** One thing said: the user's words, or the agent's with the steps it took after them. */
export type Said = { who: 'you' | 'agent'; text: string; at: number; steps: Step[]; stepsBefore: number };

/** A file a conversation changed that is still not committed in its folder. */
export type Left = {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  binary: boolean;
};

/** The agent that goes on with a conversation, and whether it picks its own session up. */
export type Taker = {
  agentId: string | null;
  name: string | null;
  resumes: boolean;
  /** Why it does not: the folder is gone, the conversation's agent is not set up here, or no agent can. */
  why: 'gone' | 'missing' | 'none' | null;
  /** Why the agent cannot start yet, when it cannot. */
  note: string | null;
};

/** A conversation read whole, as it is shown before it is brought in. */
export type Detail = Conversation & {
  model: string | null;
  /** The branch its folder is on now. */
  branchNow: string | null;
  turns: number;
  toolCalls: number;
  /** How many files it changed. */
  edited: number;
  /** What of those is still not committed in its folder; `null` when the folder is gone. */
  changed: { git: boolean; files: Left[] } | null;
  said: Said[];
  /** How many things said before these are not shown. */
  saidBefore: number;
  taker: Taker;
};

/** What the program each agent's conversations were had in is called. */
export const SOURCE_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };

/** One key for a conversation: two agents may give their sessions the same kind of names. */
export const keyOf = (one: { agent: string; id: string }) => `${one.agent}:${one.id}`;

/** The conversations whose first words, branch or folder hold every word that was typed, in any case. */
export function matching<T extends { title: string; branch: string | null; cwd: string }>(
  found: T[],
  typed: string,
): T[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return found;
  return found.filter((one) => {
    const where = `${one.title}\n${one.branch ?? ''}\n${one.cwd}`.toLowerCase();
    return words.every((word) => where.includes(word));
  });
}

/** Where a conversation worked, told from the project's folder: "the project's folder", or the way down from it. */
export function placeOf(conversation: { cwd: string }, projectPath: string): string {
  if (conversation.cwd === projectPath) return "the project's folder";
  const start = projectPath.endsWith('/') ? projectPath : `${projectPath}/`;
  return conversation.cwd.startsWith(start) ? conversation.cwd.slice(start.length) : conversation.cwd;
}

/** A path from the home folder, as "~/Projects/shop". */
export function fromHome(path: string, home: string | null): string {
  if (!home) return path;
  const start = home.endsWith('/') ? home : `${home}/`;
  if (path === home || `${path}/` === start) return '~';
  return path.startsWith(start) ? `~/${path.slice(start.length)}` : path;
}

/** Names in a line: "Claude Code", "Claude Code or Codex", "Claude Code, Codex or Gemini CLI". */
export function either(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** A project's conversations, under it. */
export type Group<P> = { project: P; conversations: Conversation[] };

/** The conversations by the project they worked in, the project worked in last first, each newest first. */
export function grouped<P extends { id: string }>(found: Conversation[], projects: P[]): Group<P>[] {
  const groups = new Map<string, Group<P>>();
  for (const one of [...found].sort((a, b) => b.lastAt - a.lastAt)) {
    const project = projects.find((candidate) => candidate.id === one.projectId);
    if (!project) continue;
    const group = groups.get(project.id) ?? { project, conversations: [] };
    group.conversations.push(one);
    groups.set(project.id, group);
  }
  return [...groups.values()];
}

/** "1 turn", "12 turns". */
export const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** What "What it changed" says beside its title. */
export function changedLine(detail: Pick<Detail, 'changed' | 'edited'>): string {
  const files = (count: number) => counted(count, 'file');
  if (!detail.changed) {
    return detail.edited > 0 ? `Its folder is gone; it changed ${files(detail.edited)} there` : 'Its folder is gone';
  }
  if (detail.edited === 0) return 'It changed no files';
  if (!detail.changed.git)
    return `${files(detail.edited)}; its folder is not in git, so what is left of them is not known`;
  const left = detail.changed.files.length;
  if (left === 0) return `None of the ${files(detail.edited)} it changed is left uncommitted`;
  return `${files(left)}, not committed, still in its folder`;
}

/** What bringing a conversation in does, in one line at the foot. */
export function footLine(detail: Pick<Detail, 'agent' | 'taskId' | 'taskTitle' | 'branchNow' | 'taker'>): string {
  const { taker } = detail;
  const name = taker.name ?? 'The agent';
  const from = SOURCE_NAMES[detail.agent] ?? detail.agent;
  if (detail.taskId) return `It is the task “${detail.taskTitle ?? ''}” already: open it to go on.`;
  switch (taker.why) {
    case 'none':
      return 'No agent is set up here to go on with it.';
    case 'gone':
      return `Becomes a task that sleeps in a working copy of its own, as its folder is gone: ${name} starts anew with this conversation as its context.`;
    case 'missing':
      return `Becomes a task that sleeps: ${from} is not set up here, so ${name} starts anew with this conversation as its context, in its folder.`;
    default: {
      const on = detail.branchNow ? ` on ${detail.branchNow}` : '';
      const cannot = taker.note ? ` ${name} cannot start yet: ${taker.note}` : '';
      return `Becomes a task that sleeps: your next message wakes ${name} with all of this, in its folder${on}.${cannot}`;
    }
  }
}
