import { describe, expect, it, vi } from 'vitest';

// The address of the page is the route; there is no page here.
vi.mock('../app/router', () => ({
  go: () => {},
  taskHref: (id: string, view = 'code') => `#/task/${id}/${view}`,
}));

import { arrange, type MenuItem } from '../core/menu';
import type { Stage } from '../core/stages';
import type { Task } from '../core/store';
import { projectItems, taskIdIn, taskItems, type TaskDoes } from './tasks';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const byName = (items: MenuItem[], label: string) => items.find((item) => item.label === label)!;

const task = (state: string, branch: string | null = 'task/limit-12'): Pick<Task, 'info'> =>
  ({ info: { id: 't1', title: 'Change the limit', branch, state } }) as Pick<Task, 'info'>;

function noting() {
  const done: string[] = [];
  const does: TaskDoes = {
    go: (href) => done.push(`go ${href}`),
    copy: (text) => done.push(`copy ${text}`),
    stop: (id) => done.push(`stop ${id}`),
    archive: (id) => done.push(`archive ${id}`),
    cleanUp: (id) => done.push(`clean up ${id}`),
    move: (id) => done.push(`move ${id}`),
    finish: (one) => done.push(`finish ${one.info.id}`),
  };
  return { done, does };
}

describe('the menu of a task', () => {
  it('opens it, copies its title and branch, and archives one whose turn it is', () => {
    const { does, done } = noting();
    const items = taskItems(task('idle'), 'turn', does);
    expect(shape(items)).toBe('Open Open its changes | Copy the title Copy the name of its branch | Archive');
    for (const item of items) item.run();
    expect(done).toEqual([
      'go #/task/t1/code',
      'go #/task/t1/changes',
      'copy Change the limit',
      'copy task/limit-12',
      'archive t1',
    ]);
  });

  it('ends a task the way Home does for its stage, and not otherwise', () => {
    const ends = (stage: Stage, state = 'idle') =>
      taskItems(task(state), stage, noting().does)
        .filter((item) => item.group === 'danger')
        .map((item) => item.label);
    expect(ends('turn')).toEqual(['Archive']);
    expect(ends('merged')).toEqual(['Clean up']);
    expect(ends('ready')).toEqual(['Merge and finish']);
    expect(ends('checks')).toEqual([]);
    expect(ends('running', 'running')).toEqual([]);
    expect(ends('needs', 'waiting_permission')).toEqual([]);
  });

  it('merges and finishes only where the list it is in can do that', () => {
    const { does } = noting();
    const { finish: _finish, ...withoutFinish } = does;
    expect(taskItems(task('idle'), 'ready', withoutFinish).map((item) => item.label)).not.toContain('Merge and finish');
  });

  it('stops the turn of a task that is at work or asks', () => {
    const { does, done } = noting();
    byName(taskItems(task('running'), 'running', does), 'Stop this turn').run();
    byName(taskItems(task('waiting_permission'), 'needs', does), 'Stop this turn').run();
    expect(done).toEqual(['stop t1', 'stop t1']);
    expect(taskItems(task('idle'), 'turn', does).map((item) => item.label)).not.toContain('Stop this turn');
  });

  it('has no "Open" for the task that is on screen, and no branch to copy where there is none', () => {
    const items = taskItems(task('idle', null), 'turn', noting().does, 't1');
    expect(shape(items)).toBe('Open its changes | Copy the title | Archive');
  });
});

describe('the menu of a project', () => {
  const project = { id: 'p1', name: 'shop', path: '/work/shop', folder: null };

  it('shows its tasks on Home, moves it into a folder, and copies where it is', () => {
    const done: string[] = [];
    const items = projectItems(project, {
      showOnHome: (id) => done.push(`home ${id}`),
      copy: (text) => done.push(`copy ${text}`),
      move: (id) => done.push(`move ${id}`),
    });
    expect(shape(items)).toBe('Show only its tasks on Home | Put into a folder… | Copy the path of its folder');
    for (const item of items) item.run();
    expect(done).toEqual(['home p1', 'move p1', 'copy /work/shop']);
  });

  it('says "move" for a project that is in a folder already', () => {
    const items = projectItems({ ...project, folder: 'Work' }, { move: () => {} });
    expect(items.map((item) => item.label)).toContain('Move to another folder…');
  });

  it('leaves the folder out where there is no way to move it', () => {
    expect(projectItems(project).map((item) => item.label)).toEqual([
      'Show only its tasks on Home',
      'Copy the path of its folder',
    ]);
  });
});

describe('a link to a task', () => {
  it('names the task whatever view it leads to', () => {
    expect(taskIdIn('#/task/abc-1')).toBe('abc-1');
    expect(taskIdIn('#/task/abc-1/changes')).toBe('abc-1');
    expect(taskIdIn('#/issues')).toBeNull();
    expect(taskIdIn('https://example.com/#/task/abc')).toBeNull();
  });
});
