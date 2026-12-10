import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { blockItems, planGroundItems } from './plan';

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

describe('the menus of the Plan', () => {
  const does = {
    rename: noop,
    addAfter: noop,
    accept: noop,
    decline: noop,
    build: noop,
    take: noop,
    remove: noop,
  };
  const about = { whyNot: undefined, agentName: 'Claude' };

  it('list a planned step with what its panel offers', () => {
    expect(shape(blockItems({ kind: 'step', state: 'planned', text: 'Add a limit' }, about, does))).toBe(
      'Add a step after it | Rename… I will do it myself | Copy its name | Build this block | Remove',
    );
  });

  it('follow the state of the block', () => {
    const labels = (state: string, kind = 'step') =>
      blockItems({ kind, state, text: 'x' } as Parameters<typeof blockItems>[0], about, does).map((item) => item.label);
    expect(labels('built')).toContain('Build it again');
    expect(labels('yours')).toContain('Give it back to Claude');
    expect(labels('yours')).not.toContain('Build this block');
    expect(labels('proposed')).toEqual([
      'Add a step after it',
      'Rename…',
      'Add it to the plan',
      'Not needed',
      'Copy its name',
    ]);
    // A block that is being built is left alone until the turn ends.
    expect(labels('building')).toEqual(['Add a step after it', 'Rename…', 'Copy its name']);
    expect(labels('planned', 'note')).toEqual(['Rename…', 'Copy its name', 'Remove']);
  });

  it('say why the agent cannot be asked to build right now', () => {
    const items = blockItems(
      { kind: 'step', state: 'planned', text: 'x' },
      { whyNot: 'Wait until Claude has finished its turn', agentName: 'Claude' },
      does,
    );
    expect(byName(items, 'Build this block').disabled).toBe('Wait until Claude has finished its turn');
  });

  it('add to the plan from its ground', () => {
    const added: string[] = [];
    const items = planGroundItems({ add: (kind) => added.push(kind), tidy: () => added.push('tidy') });
    expect(shape(items)).toBe('Add a step Add a question Add a note | Tidy up');
    for (const item of items) item.run();
    expect(added).toEqual(['step', 'ask', 'note', 'tidy']);
  });
});
