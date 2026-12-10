import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';
import type { Block, BlockKind } from '../core/plan';

/**
 * What a right click offers in the Plan view: on a block of the chart, and on
 * the ground around the blocks. Each item is a button of the view: the row
 * over the chart, or the panel of the picked block.
 */

/** What the items of a block do. */
export type BlockDoes = {
  rename: () => void;
  addAfter: () => unknown;
  accept: () => unknown;
  decline: () => unknown;
  build: () => unknown;
  /** Takes the block for the user, or gives it back to the agent. */
  take: () => unknown;
  remove: () => unknown;
  copy?: (text: string) => unknown;
};

/** The items of one block of the plan. `whyNot` is what keeps the agent from being sent a message right now. */
export function blockItems(
  block: Pick<Block, 'kind' | 'state' | 'text'>,
  about: { whyNot: string | undefined; agentName: string },
  does: BlockDoes,
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const items: MenuItem[] = [];
  const note = block.kind === 'note';
  if (!note) items.push({ group: 'create', label: 'Add a step after it', run: does.addAfter });
  items.push({ group: 'edit', label: 'Rename…', run: does.rename });
  if (block.state === 'proposed') {
    items.push({ group: 'edit', label: 'Add it to the plan', run: does.accept });
    items.push({ group: 'edit', label: 'Not needed', run: does.decline });
  } else if (!note && block.state !== 'building') {
    items.push({
      group: 'edit',
      label: block.state === 'yours' ? `Give it back to ${about.agentName}` : 'I will do it myself',
      run: does.take,
    });
    if (block.state !== 'yours') {
      items.push({
        group: 'agent',
        label: block.state === 'built' ? 'Build it again' : 'Build this block',
        disabled: about.whyNot,
        run: does.build,
      });
    }
  }
  items.push({ group: 'clipboard', label: 'Copy its name', run: () => copy(block.text) });
  // A block that is being built, or waits for a yes, has no "Remove" in its panel either.
  if (block.state !== 'proposed' && (note || block.state !== 'building')) {
    items.push({ group: 'danger', label: 'Remove', run: does.remove });
  }
  return items;
}

/** The items of the chart's ground. */
export function planGroundItems(does: { add: (kind: BlockKind) => unknown; tidy: () => void }): MenuItem[] {
  return [
    { group: 'create', label: 'Add a step', run: () => does.add('step') },
    { group: 'create', label: 'Add a question', run: () => does.add('ask') },
    { group: 'create', label: 'Add a note', run: () => does.add('note') },
    { group: 'view', label: 'Tidy up', run: does.tidy },
  ];
}
