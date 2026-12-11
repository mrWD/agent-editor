import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { codeItems, type CodeAbout, type CodeDoes } from './code';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const byName = (items: MenuItem[], label: string) => items.find((item) => item.label === label)!;

const plain: CodeAbout = {
  selection: false,
  agentLine: false,
  agentLines: 0,
  dirty: false,
  definition: false,
  paste: true,
  agentName: 'Claude',
};
const noop = () => {};
const does: CodeDoes = {
  definition: noop,
  cut: noop,
  copy: noop,
  paste: noop,
  selectAll: noop,
  ask: noop,
  find: noop,
  findInProject: noop,
  save: noop,
  keep: noop,
  undo: noop,
};

describe('the menu of the code', () => {
  it('without a selection lists the clipboard, the agent and the search; cut and copy say what they wait for', () => {
    const items = codeItems(plain, does);
    expect(shape(items)).toBe('Cut Copy Paste Select all | Ask Claude about this line | Find… Find in the project…');
    expect(byName(items, 'Cut').disabled).toBe('Nothing is selected');
    expect(byName(items, 'Copy').disabled).toBe('Nothing is selected');
    expect(byName(items, 'Paste').disabled).toBeUndefined();
  });

  it('with a selection cuts and copies it, and asks the agent about it with the key that does the same', () => {
    const items = codeItems({ ...plain, selection: true }, does);
    expect(byName(items, 'Cut').disabled).toBeUndefined();
    expect(byName(items, 'Copy').disabled).toBeUndefined();
    expect(byName(items, 'Ask Claude about the selection').keys).toBe('Mod+K');
    expect(items.map((item) => item.label)).not.toContain('Ask Claude about this line');
  });

  it('offers no question to an agent in a task nobody but the user works on', () => {
    const labels = (about: CodeAbout) => codeItems(about, does).map((item) => item.label);
    expect(labels({ ...plain, byHand: true }).some((label) => label.startsWith('Ask '))).toBe(false);
    expect(labels({ ...plain, byHand: true, selection: true }).some((label) => label.startsWith('Ask '))).toBe(false);
  });

  it('looks for the selection in the whole project, with the key that does the same', () => {
    let asked = 0;
    const items = codeItems(plain, { ...does, findInProject: () => asked++ });
    expect(byName(items, 'Find in the project…').keys).toBe('Mod+Shift+F');
    byName(items, 'Find in the project…').run();
    expect(asked).toBe(1);
  });

  it('goes to the definition only where a language server answers that', () => {
    expect(shape(codeItems({ ...plain, definition: true }, does))).toMatch(/^Go to definition \| Cut/);
    expect(byName(codeItems({ ...plain, definition: true }, does), 'Go to definition').keys).toBe('F12');
    expect(codeItems(plain, does).map((item) => item.label)).not.toContain('Go to definition');
  });

  it('on a line the agent wrote keeps or undoes what it wrote in the file', () => {
    const items = codeItems({ ...plain, agentLine: true, agentLines: 3 }, does);
    expect(shape(items)).toBe(
      'Keep what Claude wrote in this file | Cut Copy Paste Select all | Ask Claude about this line | Find… Find in the project… | ' +
        'Undo what Claude wrote in this file',
    );
    expect(byName(items, 'Undo what Claude wrote in this file').group).toBe('danger');
    // The same rule as the button over the code: the user's own edits are saved first.
    const edited = codeItems({ ...plain, agentLine: true, agentLines: 3, dirty: true }, does);
    expect(byName(edited, 'Undo what Claude wrote in this file').disabled).toBe('Save your own edits first');
    expect(byName(edited, 'Save').keys).toBe('Mod+S');
  });

  it('leaves "Paste" out where the clipboard cannot be read, rather than list an item that does nothing', () => {
    expect(codeItems({ ...plain, paste: false }, does).map((item) => item.label)).not.toContain('Paste');
  });

  it('runs what each item stands for', () => {
    const done: string[] = [];
    const noting = Object.fromEntries(
      Object.keys(does).map((name) => [name, () => done.push(name)]),
    ) as unknown as CodeDoes;
    const items = codeItems({ ...plain, selection: true, definition: true, dirty: true, agentLine: true }, noting);
    for (const item of items) item.run();
    expect(done.sort()).toEqual(Object.keys(does).sort());
  });
});
