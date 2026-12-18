import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { automationItems, checkItems, doneLineItems, findingItems, issueItems } from './lists';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const byName = (items: MenuItem[], label: string) => {
  const found = items.find((item) => item.label === label);
  if (!found) throw new Error(`No item "${label}"`);
  return found;
};
const noop = () => {};

describe('the menus of the other lists', () => {
  it('list a check by how it stands', () => {
    const does = { show: noop, run: noop, stop: noop, send: noop, turn: noop, remove: noop };
    const about = { busy: false, canAsk: true, agentName: 'Claude' };
    const check = { title: 'Lint', command: 'npm run lint', state: 'none' as const, on: true, from: 'package.json' };
    expect(shape(checkItems(check, about, does))).toBe(
      'Show what it printed | Run Turn off for this project | Copy the command',
    );
    expect(shape(checkItems({ ...check, state: 'running' }, about, does))).toMatch(/\| Stop Turn off/);
    const failed = checkItems({ ...check, state: 'failed', from: 'you', on: false }, { ...about, canAsk: false }, does);
    expect(shape(failed)).toBe(
      'Show what it printed | Run again Turn on for this project | Copy the command | Ask agent to fix | Remove',
    );
    expect(byName(failed, 'Ask agent to fix').disabled).toBe('Claude is working. Ask when its turn ends.');
  });

  it('list a line about the site, which is turned for one task too', () => {
    const turned: string[] = [];
    const does = {
      show: noop,
      run: noop,
      stop: noop,
      send: noop,
      turn: () => turned.push('project'),
      turnHere: () => turned.push('task'),
      remove: noop,
    };
    const about = { busy: false, canAsk: true, agentName: 'Claude' };
    const line = {
      title: 'SEO of "/pricing"',
      command: 'seo "/pricing": no new errors',
      state: 'none' as const,
      on: false,
      from: "the project's set",
      site: { own: false, project: true },
    };
    // Off in this task for want of a change to the frontend, and on for the project all the while.
    const ofSet = checkItems(line, about, does);
    expect(shape(ofSet)).toBe(
      'Show what it printed | Run Turn on for this task Turn off for this project | Copy the line',
    );
    byName(ofSet, 'Turn on for this task').run();
    byName(ofSet, 'Turn off for this project').run();
    expect(turned).toEqual(['task', 'project']);
    // A line the task brought with it is the task's alone: turned there, and taken out of it.
    const own = checkItems({ ...line, on: true, from: 'this task', site: { own: true } }, about, does);
    expect(shape(own)).toBe('Show what it printed | Run Turn off for this task | Copy the line | Remove');
  });

  it('list a line of "Done when"', () => {
    const set: boolean[] = [];
    const does = { show: noop, set: (done: boolean) => set.push(done), remove: noop };
    const open = doneLineItems({ text: 'The docs say so', done: false, from: 'issue' }, { busy: false }, does);
    expect(shape(open)).toBe('Show it | Yes, this is done | Copy the line');
    byName(open, 'Yes, this is done').run();
    const done = doneLineItems({ text: 'x', done: true, from: 'you' }, { busy: false }, does);
    expect(shape(done)).toBe('Show it | Not done after all | Copy the line | Remove');
    byName(done, 'Not done after all').run();
    expect(set).toEqual([true, false]);
  });

  it('list a finding of Health', () => {
    const does = { fix: noop, ignore: noop };
    const finding = { title: 'No tests', detail: 'The project has no test command.' };
    const items = findingItems(finding, { busy: false, agentChosen: false }, does);
    expect(shape(items)).toBe('Start a task that fixes it | Ignore | Copy what is missing');
    expect(byName(items, 'Start a task that fixes it').disabled).toBe('Choose an agent first');
  });

  it('list an automation; one that came with the editor cannot be removed', () => {
    const does = { turn: noop, remove: noop };
    expect(shape(automationItems({ on: true, builtIn: true }, { busy: false }, does))).toBe('Turn off');
    expect(shape(automationItems({ on: false, builtIn: false }, { busy: false }, does))).toBe('Turn on | Remove');
  });

  it('list one that goes by the clock with Run now', () => {
    const done: string[] = [];
    const does = { turn: noop, remove: noop, runNow: () => done.push('run') };
    const items = automationItems({ on: true, builtIn: false, byClock: true }, { busy: false }, does);
    expect(shape(items)).toBe('Run now | Turn off | Remove');
    byName(items, 'Run now').run();
    expect(done).toEqual(['run']);
    expect(
      byName(automationItems({ on: true, builtIn: false, byClock: true }, { busy: true }, does), 'Run now').disabled,
    ).toBeTruthy();
    // One that waits for something to happen has nothing to run now.
    expect(shape(automationItems({ on: true, builtIn: false, byClock: false }, { busy: false }, does))).toBe(
      'Turn off | Remove',
    );
  });

  it('list an issue with the buttons of its row', () => {
    const done: string[] = [];
    const issue = {
      key: '#12',
      title: 'Raise the limit',
      url: 'https://example.com/issues/12',
      read: () => done.push('read'),
      start: { disabled: false, press: () => done.push('start') },
    };
    const items = issueItems(issue, (text) => done.push(`copy ${text}`));
    expect(shape(items)).toBe(
      'Read it here Open it in the tracker | Start a task on it | Copy its key Copy its title Copy the link',
    );
    byName(items, 'Read it here').run();
    byName(items, 'Start a task on it').run();
    byName(items, 'Copy the link').run();
    expect(done).toEqual(['read', 'start', 'copy https://example.com/issues/12']);
    // An issue that has a task has nothing to start.
    expect(issueItems({ ...issue, start: null }).map((item) => item.label)).not.toContain('Start a task on it');
    expect(
      byName(issueItems({ ...issue, start: { disabled: true, press: noop } }), 'Start a task on it').disabled,
    ).toBeTruthy();
  });
});
