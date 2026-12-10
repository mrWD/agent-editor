import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { fileItems, inFolder, saidItems, stepItems } from './conversation';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const noop = () => {};

describe('the menus of the conversation', () => {
  it('copy what was said, as it was written', () => {
    const copied: string[] = [];
    const copy = (text: string) => copied.push(text);
    saidItems('message', 'Change the limit', copy)[0]!.run();
    saidItems('answer', 'Done:\n\n```ts\nlimit: 5\n```', copy)[0]!.run();
    expect(copied).toEqual(['Change the limit', 'Done:\n\n```ts\nlimit: 5\n```']);
    expect(saidItems('answer', 'x').map((item) => item.label)).toEqual(['Copy the answer']);
    expect(saidItems('note', 'x').map((item) => item.label)).toEqual(['Copy the note']);
    // A message of pictures alone has no words to copy.
    expect(saidItems('message', '  ')).toEqual([]);
  });

  it('open a file of the task and copy its path both ways', () => {
    const done: string[] = [];
    const does = {
      open: (path: string, line?: number) => done.push(`open ${path}:${line}`),
      copy: (t: string) => done.push(t),
    };
    const items = fileItems({ path: 'src/app.ts', line: 7 }, '/work/shop', does);
    expect(shape(items)).toBe('Open the file | Copy the path Copy the path from the project');
    for (const item of items) item.run();
    expect(done).toEqual(['open src/app.ts:7', '/work/shop/src/app.ts', 'src/app.ts']);
  });

  it('only copy the path of a file outside the task, or of one that is gone', () => {
    expect(inFolder('src/app.ts')).toBe(true);
    expect(inFolder('/etc/hosts')).toBe(false);
    expect(inFolder('C:\\Windows\\hosts')).toBe(false);
    expect(shape(fileItems({ path: '/etc/hosts' }, '/work/shop', { open: noop }))).toBe('Copy the path');
    expect(shape(fileItems({ path: 'src/old.ts' }, '/work/shop', { open: noop }, true))).toBe(
      'Copy the path Copy the path from the project',
    );
  });

  it('offer a step its file, or the command it ran', () => {
    const does = { open: noop, copy: noop };
    expect(shape(stepItems({ path: 'src/app.ts', title: 'Read src/app.ts', toolKind: 'read' }, '/w', does))).toMatch(
      /^Open the file/,
    );
    expect(shape(stepItems({ path: null, title: 'npm test', toolKind: 'execute' }, '/w', does))).toBe(
      'Copy the command',
    );
    expect(shape(stepItems({ path: null, title: 'limiter', toolKind: 'search' }, '/w', does))).toBe('Copy the line');
    expect(stepItems({ path: null, title: '', toolKind: 'other' }, '/w', does)).toEqual([]);
  });
});
