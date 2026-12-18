import { describe, expect, it } from 'vitest';
import {
  changedLine,
  either,
  footLine,
  fromHome,
  grouped,
  matching,
  placeOf,
  type Conversation,
  type Detail,
  type Taker,
} from './imports';

const conversation = (
  title: string,
  branch: string | null,
  cwd = '/code/shop',
  more: Partial<Conversation> = {},
): Conversation => ({
  agent: 'claude',
  id: title,
  title,
  startedAt: 1,
  lastAt: 2,
  cwd,
  folderThere: true,
  branch,
  taskId: null,
  taskTitle: null,
  projectId: 'shop',
  ...more,
});

describe('finding a conversation to bring in', () => {
  const all = [
    conversation('Take the login limit from config', 'fix/login-limit'),
    conversation('Why is the cart slow?', null, '/code/shop/packages/web'),
    conversation('займись APP-12706', 'fix/app-12706-employee'),
  ];

  it('keeps every one while nothing is typed', () => {
    expect(matching(all, '')).toEqual(all);
    expect(matching(all, '   ')).toEqual(all);
  });

  it('looks in the first words, the branch and the folder, in any case', () => {
    expect(matching(all, 'LOGIN').map((one) => one.title)).toEqual(['Take the login limit from config']);
    expect(matching(all, 'app-12706').map((one) => one.title)).toEqual(['займись APP-12706']);
    expect(matching(all, 'packages').map((one) => one.title)).toEqual(['Why is the cart slow?']);
    expect(matching(all, 'ЗАЙМИСЬ')).toHaveLength(1);
  });

  it('wants every word that was typed, wherever each is', () => {
    expect(matching(all, 'limit fix/').map((one) => one.title)).toEqual(['Take the login limit from config']);
    expect(matching(all, 'limit cart')).toEqual([]);
  });

  it('says where a conversation worked, from the project’s folder', () => {
    expect(placeOf(all[0]!, '/code/shop')).toBe("the project's folder");
    expect(placeOf(all[1]!, '/code/shop')).toBe('packages/web');
    // A neighbour whose name begins the same is not inside.
    expect(placeOf(conversation('x', null, '/code/shop-two'), '/code/shop')).toBe('/code/shop-two');
  });
});

describe('the list of conversations', () => {
  it('groups them by project, the project worked in last first, each newest first; others are left out', () => {
    const projects = [
      { id: 'shop', name: 'shop' },
      { id: 'blog', name: 'blog' },
    ];
    const found = [
      conversation('old of the shop', null, '/code/shop', { lastAt: 1 }),
      conversation('of the blog', null, '/code/blog', { lastAt: 5, projectId: 'blog', agent: 'codex' }),
      conversation('new of the shop', null, '/code/shop', { lastAt: 9 }),
      conversation('of no project', null, '/code/x', { lastAt: 10, projectId: null }),
    ];
    const groups = grouped(found, projects);
    expect(groups.map((group) => [group.project.id, group.conversations.map((one) => one.title)])).toEqual([
      ['shop', ['new of the shop', 'old of the shop']],
      ['blog', ['of the blog']],
    ]);
  });

  it('shows paths from the home folder and names agents in a line', () => {
    expect(fromHome('/Users/me/Projects/shop', '/Users/me')).toBe('~/Projects/shop');
    expect(fromHome('/Users/me', '/Users/me/')).toBe('~');
    expect(fromHome('/Users/meet/x', '/Users/me')).toBe('/Users/meet/x');
    expect(fromHome('/srv/x', null)).toBe('/srv/x');
    expect(either(['Claude Code'])).toBe('Claude Code');
    expect(either(['Claude Code', 'Codex', 'Gemini CLI'])).toBe('Claude Code, Codex or Gemini CLI');
  });
});

describe('what bringing a conversation in does', () => {
  const taker = (more: Partial<Taker> = {}): Taker => ({
    agentId: 'codex',
    name: 'Codex',
    resumes: true,
    why: null,
    note: null,
    ...more,
  });
  const detail = (more: Partial<Detail> = {}) => ({
    agent: 'codex',
    taskId: null,
    taskTitle: null,
    branchNow: 'main',
    taker: taker(),
    ...more,
  });

  it('wakes the agent with its own session when it can', () => {
    expect(footLine(detail())).toBe(
      'Becomes a task that sleeps: your next message wakes Codex with all of this, in its folder on main.',
    );
    expect(
      footLine(detail({ taker: taker({ note: 'Needs Node.js: the npx command was not found.' }), branchNow: null })),
    ).toBe(
      'Becomes a task that sleeps: your next message wakes Codex with all of this, in its folder. Codex cannot start yet: Needs Node.js: the npx command was not found.',
    );
  });

  it('says so when the agent starts anew with the conversation as its context', () => {
    expect(footLine(detail({ taker: taker({ resumes: false, why: 'gone' }) }))).toBe(
      'Becomes a task that sleeps in a working copy of its own, as its folder is gone: Codex starts anew with this conversation as its context.',
    );
    expect(
      footLine(detail({ agent: 'gemini', taker: taker({ name: 'Claude', resumes: false, why: 'missing' }) })),
    ).toBe(
      'Becomes a task that sleeps: Gemini CLI is not set up here, so Claude starts anew with this conversation as its context, in its folder.',
    );
    expect(footLine(detail({ taker: taker({ agentId: null, name: null, why: 'none' }) }))).toBe(
      'No agent is set up here to go on with it.',
    );
    expect(footLine(detail({ taskId: 't1', taskTitle: 'Fix the cart' }))).toBe(
      'It is the task “Fix the cart” already: open it to go on.',
    );
  });

  it('says what of its changes is left in its folder', () => {
    const file = { path: 'a.ts', kind: 'added' as const, added: 2, removed: 0, binary: false };
    expect(changedLine({ edited: 3, changed: { git: true, files: [file] } })).toBe(
      '1 file, not committed, still in its folder',
    );
    expect(changedLine({ edited: 2, changed: { git: true, files: [] } })).toBe(
      'None of the 2 files it changed is left uncommitted',
    );
    expect(changedLine({ edited: 0, changed: { git: true, files: [] } })).toBe('It changed no files');
    expect(changedLine({ edited: 2, changed: { git: false, files: [] } })).toBe(
      '2 files; its folder is not in git, so what is left of them is not known',
    );
    expect(changedLine({ edited: 1, changed: null })).toBe('Its folder is gone; it changed 1 file there');
  });
});
