import { describe, expect, it } from 'vitest';
import {
  blockedWhy,
  branchLine,
  branchMatches,
  requestLine,
  requestMatches,
  startFromOf,
  whereBranchIs,
  type Branch,
  type OpenRequest,
} from './startFrom';

const request = (over: Partial<OpenRequest> = {}): OpenRequest => ({
  number: 128,
  name: 'PR #128',
  title: 'Allow six attempts',
  url: 'https://github.com/x/shop/pull/128',
  draft: false,
  branch: 'feat/six-attempts',
  base: 'main',
  own: true,
  author: 'ann',
  updatedAt: 0,
  body: '',
  taskId: null,
  ...over,
});

const branch = (over: Partial<Branch> = {}): Branch => ({
  name: 'feat/pages',
  local: true,
  remote: false,
  at: 0,
  subject: 'Pages of fifty',
  author: 'Bo',
  taskId: null,
  openIn: null,
  ...over,
});

const when = (at: number) => `at ${at}`;
const titled = (taskId: string) => `Task ${taskId}`;

describe('what a new task starts from', () => {
  it('tells the core the request or the branch picked, and nothing for a branch of its own', () => {
    expect(startFromOf('new', request(), branch())).toBeNull();
    expect(startFromOf('request', request(), null)).toEqual({ request: 128 });
    expect(startFromOf('request', null, branch())).toBeNull();
    expect(startFromOf('branch', null, branch())).toEqual({ branch: 'feat/pages' });
    expect(startFromOf('branch', request(), null)).toBeNull();
  });

  it('finds a request by its number, its title, who opened it or its branch, every word of the search', () => {
    const one = request();
    expect(requestMatches(one, '')).toBe(true);
    expect(requestMatches(one, '#128')).toBe(true);
    expect(requestMatches(one, '128')).toBe(true);
    expect(requestMatches(one, 'six ANN')).toBe(true);
    expect(requestMatches(one, 'feat/six')).toBe(true);
    expect(requestMatches(one, 'six bo')).toBe(false);
    expect(requestMatches(request({ name: 'MR !48', number: 48 }), '!48')).toBe(true);
  });

  it('finds a branch by its name, its last commit or who made it', () => {
    expect(branchMatches(branch(), 'pages')).toBe(true);
    expect(branchMatches(branch(), 'fifty bo')).toBe(true);
    expect(branchMatches(branch(), 'limits')).toBe(false);
  });

  it('says where a branch is and who made its last commit when', () => {
    expect(whereBranchIs(branch(), 'origin')).toBe('only here');
    expect(whereBranchIs(branch({ local: false, remote: true }), 'origin')).toBe('only on origin');
    expect(whereBranchIs(branch({ remote: true }), 'upstream')).toBe('here and on upstream');
    expect(whereBranchIs(branch({ local: false, remote: true }), null)).toBe('only on the remote');
    expect(branchLine(branch({ at: 5 }), 'origin', when)).toBe('Bo · at 5 · only here');
    expect(branchLine(branch({ author: '' }), 'origin', when)).toBe('only here');
  });

  it('says who opened a request, from where into where, and when it changed', () => {
    expect(requestLine(request({ updatedAt: 7 }), when)).toBe('ann · feat/six-attempts into main · changed at 7');
    expect(requestLine(request({ author: '' }), when)).toBe('feat/six-attempts into main');
  });

  it('keeps one task from opening a branch another task or a folder has, and lets a race start from it', () => {
    const none = { request: null, branch: null };
    expect(blockedWhy(none, false, null, titled)).toBeNull();
    expect(blockedWhy({ request: request(), branch: null }, false, null, titled)).toBeNull();
    expect(blockedWhy({ request: request({ taskId: 't1' }), branch: null }, false, null, titled)).toBe(
      '“Task t1” works on feat/six-attempts already. Open it to go on there.',
    );
    expect(blockedWhy({ request: null, branch: branch({ taskId: 't2' }) }, false, null, titled)).toBe(
      '“Task t2” works on feat/pages already. Open it to go on there.',
    );
    const open = branch({ name: 'main', openIn: '/code/shop' });
    expect(blockedWhy({ request: null, branch: open }, false, '/code/shop', titled)).toMatch(
      /^main is checked out in the project's folder, and one branch cannot be open in two folders at once\./,
    );
    expect(blockedWhy({ request: null, branch: open }, false, null, titled)).toMatch(
      /^main is checked out in \/code\/shop,/,
    );
    // Each agent of a race gets a branch of its own made from it: nothing stands in the way.
    expect(blockedWhy({ request: null, branch: open }, true, null, titled)).toBeNull();
    expect(blockedWhy({ request: request({ taskId: 't1' }), branch: null }, true, null, titled)).toBeNull();
  });
});
