import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { changedFileItems, changeItems, commitItems } from './changes';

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

describe('the menus of Changes', () => {
  it('list a file that is not committed, with "Revert" last and never done at once', () => {
    const done: string[] = [];
    const items = changedFileItems(
      { path: 'src/app.ts', kind: 'modified' },
      { cwd: '/work/shop', selected: false, ticked: true, busy: false },
      {
        show: () => done.push('show'),
        openInEditor: () => done.push('editor'),
        tick: () => done.push('tick'),
        askRevert: () => (done.push('ask to revert'), null),
        copy: (text) => done.push(`copy ${text}`),
      },
    );
    expect(shape(items)).toBe(
      'Show its changes Open in the editor | Leave it out of the commit | ' +
        'Copy the path Copy the path from the project | Revert…',
    );
    for (const item of items) item.run();
    expect(done).toEqual(['show', 'editor', 'tick', 'copy /work/shop/src/app.ts', 'copy src/app.ts', 'ask to revert']);
  });

  it('fit the file: one on show, one left out, one that is deleted', () => {
    const does = { show: noop, openInEditor: noop, tick: noop, askRevert: () => null };
    const items = changedFileItems(
      { path: 'a.ts', kind: 'deleted' },
      { cwd: '/w', selected: true, ticked: false, busy: true },
      does,
    );
    expect(shape(items)).toBe('Put it into the commit | Copy the path Copy the path from the project | Revert…');
    expect(byName(items, 'Revert…').disabled).toBe('Wait until what is under way has ended');
    // Before the first commit of a repository there is nothing to put a file back to, and the menu says so.
    const noRevert = 'There is no commit yet to put it back to';
    const early = changedFileItems(
      { path: 'a.ts', kind: 'added' },
      { cwd: '/w', selected: true, ticked: true, busy: false, noRevert },
      does,
    );
    expect(byName(early, 'Revert…').disabled).toBe(noRevert);
    const change = changeItems(
      { ticked: true, busy: false, agentName: 'Claude', opens: true, line: null, noRevert },
      { tick: noop, openInEditor: noop, ask: noop, askRevert: () => null },
    );
    expect(byName(change, 'Revert this change…').disabled).toBe(noRevert);
  });

  it('list a change, and a line of it when the click was on a line', () => {
    const does = { tick: noop, openInEditor: noop, ask: noop, askRevert: () => null };
    const about = { ticked: true, busy: false, agentName: 'Claude', opens: true };
    expect(shape(changeItems({ ...about, line: null }, does))).toBe(
      'Open in the editor | Leave this change out of the commit | Revert this change…',
    );
    expect(shape(changeItems({ ...about, line: { text: '  limit: 5,', deleted: false } }, does))).toBe(
      'Open in the editor at this line | Leave this change out of the commit | Copy the line | ' +
        'Ask Claude about this line | Revert this change…',
    );
    // In a task nobody but the user works on there is no agent to ask.
    expect(shape(changeItems({ ...about, byHand: true, line: { text: '  limit: 5,', deleted: false } }, does))).toBe(
      'Open in the editor at this line | Leave this change out of the commit | Copy the line | Revert this change…',
    );
    // A line that was taken out is at no line of the file now.
    expect(shape(changeItems({ ...about, line: { text: 'x', deleted: true } }, does))).toMatch(
      /^Open in the editor \|/,
    );
    expect(shape(changeItems({ ...about, opens: false, ticked: false, line: null }, does))).toBe(
      'Put this change into the commit | Revert this change…',
    );
  });

  it('list a commit: undone while it waits for a push, reverted once it is pushed', () => {
    const made = { hash: 'abc123def', subject: 'Raise the limit', pushed: false };
    const does = { show: noop, pressOwn: () => null };
    const newest = commitItems(made, { busy: false, newest: true }, does);
    expect(shape(newest)).toBe('Show what it changed | Copy its hash Copy its subject | Undo');
    expect(byName(newest, 'Undo').disabled).toBeUndefined();
    const older = commitItems(made, { busy: false, newest: false }, does);
    expect(byName(older, 'Undo').disabled).toBe('Undo the commits above this one first');
    const pushed = commitItems({ ...made, pushed: true }, { busy: false, newest: false }, does);
    expect(shape(pushed)).toBe('Show what it changed | Copy its hash Copy its subject | Revert…');
  });
});
