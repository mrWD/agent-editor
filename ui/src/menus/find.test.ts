import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { foundFileItems, matchItems, type FoundDoes } from './find';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const byName = (items: MenuItem[], label: string) => items.find((item) => item.label === label)!;

function list(replace = false) {
  const done: string[] = [];
  const does: FoundDoes = {
    open: () => done.push('open'),
    replace: replace ? () => done.push('replace') : undefined,
    leaveOut: () => done.push('leave out'),
    copy: (text) => done.push(`copy ${text}`),
  };
  return { done, does };
}

const cwd = '/work/shop';
const line = { path: 'src/rateLimit.ts', text: '  limit: 5,' };

describe('the menu of a line that was found', () => {
  it('opens it, copies the line or the path, and leaves it out of the list', () => {
    const { done, does } = list();
    const items = matchItems(line, cwd, does);
    expect(shape(items)).toBe(
      'Open | Copy the line Copy the path Copy the path from the project | Leave it out of the list',
    );
    byName(items, 'Open').run();
    byName(items, 'Copy the line').run();
    byName(items, 'Copy the path').run();
    byName(items, 'Copy the path from the project').run();
    byName(items, 'Leave it out of the list').run();
    expect(done).toEqual([
      'open',
      'copy   limit: 5,',
      'copy /work/shop/src/rateLimit.ts',
      'copy src/rateLimit.ts',
      'leave out',
    ]);
  });

  it('replaces the match while there is something to replace with', () => {
    const { done, does } = list(true);
    const items = matchItems(line, cwd, does);
    expect(shape(items)).toMatch(/^Open \| Replace \| Copy the line/);
    byName(items, 'Replace').run();
    expect(done).toEqual(['replace']);
  });
});

describe('the menu of a file with matches', () => {
  it('opens it, copies its path, and leaves the file out of the list', () => {
    const { done, does } = list();
    const items = foundFileItems('src/rateLimit.ts', cwd, does);
    expect(shape(items)).toBe('Open | Copy the path Copy the path from the project | Leave the file out of the list');
    byName(items, 'Leave the file out of the list').run();
    byName(items, 'Open').run();
    expect(done).toEqual(['leave out', 'open']);
  });

  it('replaces every match of the file while there is something to replace with', () => {
    const { done, does } = list(true);
    const items = foundFileItems('src/rateLimit.ts', cwd, does);
    expect(shape(items)).toMatch(/^Open \| Replace all in this file \| Copy the path/);
    byName(items, 'Replace all in this file').run();
    expect(done).toEqual(['replace']);
  });
});
