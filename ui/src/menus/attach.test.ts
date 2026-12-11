import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { attachItems, commitItems, type AttachAbout } from './attach';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const byName = (items: MenuItem[], label: string) => {
  const found = items.find((item) => item.label === label);
  if (!found) throw new Error(`No item "${label}"`);
  return found;
};

describe('the menu of the "Attach" button', () => {
  const about: AttachAbout = {
    shown: 'src/middleware/rateLimit.ts',
    problemsOfShown: 2,
    problems: 5,
    terminals: ['Terminal 2', 'Terminal'],
    git: true,
  };
  const calls: string[] = [];
  const does = {
    projectFile: () => void calls.push('project'),
    computerFile: () => void calls.push('computer'),
    problems: (only: string | null) => void calls.push(`problems ${only}`),
    terminal: (index: number) => void calls.push(`terminal ${index}`),
    changes: () => void calls.push('changes'),
    commit: () => void calls.push('commit'),
  };

  it('lists the files first, then what the editor knows, then what git knows', () => {
    const items = attachItems(about, does);
    expect(shape(items)).toBe(
      'A file or folder of the project… A file from your computer… | The problems of rateLimit.ts All the problems the editor shows What Terminal 2 printed What Terminal printed | The changes so far A commit…',
    );
    expect(items.every((item) => item.disabled === undefined)).toBe(true);
    for (const item of items) void item.run();
    expect(calls).toEqual([
      'project',
      'computer',
      'problems src/middleware/rateLimit.ts',
      'problems null',
      'terminal 0',
      'terminal 1',
      'changes',
      'commit',
    ]);
  });

  it('says what each item waits for where there is nothing to add', () => {
    const items = attachItems({ shown: 'a.ts', problemsOfShown: 0, problems: 0, terminals: [], git: false }, does);
    expect(byName(items, 'The problems of a.ts').disabled).toBe('The editor shows no problem in it');
    expect(byName(items, 'All the problems the editor shows').disabled).toBe('The editor shows no problems');
    expect(byName(items, 'What the terminal printed').disabled).toBe('No terminal of this task has been opened');
    expect(byName(items, 'The changes so far').disabled).toBe('This task works in a folder without git');
    expect(byName(items, 'A commit…').disabled).toBe('This task works in a folder without git');
    // With no file in front there is no file to name.
    expect(shape(attachItems({ ...about, shown: null }, does))).not.toContain('The problems of');
  });

  it('lists the commits of the task to pick one', () => {
    const picked: string[] = [];
    const items = commitItems(
      [
        { hash: 'abc1234def', short: 'abc1234', subject: 'Add a limit' },
        { hash: '0011223344', short: '0011223', subject: 'Start' },
      ],
      (commit) => void picked.push(commit.hash),
    );
    expect(shape(items)).toBe('abc1234 Add a limit 0011223 Start');
    void items[1]!.run();
    expect(picked).toEqual(['0011223344']);
  });
});
