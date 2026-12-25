import { describe, expect, it } from 'vitest';
import {
  changedWords,
  everyPlace,
  foundWords,
  issueMarks,
  issuesOf,
  lastSaid,
  linesAround,
  LOOK_LINES,
  nextScope,
} from './searchLook';
import type { FeedItem, Issue, ProjectIssues } from './store';

const issue = (key: string, title: string, taskId: string | null = null): Issue => ({
  key,
  id: key,
  title,
  url: `https://example.test/${key}`,
  state: 'open',
  body: '',
  labels: [],
  assignee: null,
  updatedAt: 0,
  taskId,
});

const project = (projectId: string, source: ProjectIssues['source'], issues: Issue[]): ProjectIssues => ({
  projectId,
  source,
  host: null,
  label: '',
  linearTeam: null,
  jiraProject: null,
  issues,
  problem: null,
  requestShort: null,
});

describe('the words over the list', () => {
  it('counts what was found and the projects it was found in', () => {
    expect(foundWords(0, 0)).toBe('');
    expect(foundWords(3, 0)).toBe('3 found');
    expect(foundWords(1, 1)).toBe('1 found in 1 project');
    expect(foundWords(14, 2)).toBe('14 found in 2 projects');
  });
});

describe('Tab: the next place to look', () => {
  const scopes = ['all', 'tasks', 'files', 'commands'];
  it('goes round, forwards and backwards', () => {
    expect(nextScope(scopes, 'all')).toBe('tasks');
    expect(nextScope(scopes, 'commands')).toBe('all');
    expect(nextScope(scopes, 'all', true)).toBe('commands');
    expect(nextScope(scopes, 'files', true)).toBe('tasks');
  });
  it('starts at an end when the place it was at is gone', () => {
    // "Code" is offered only once the code was looked through; a new query takes it away.
    expect(nextScope(scopes, 'code')).toBe('all');
    expect(nextScope(scopes, 'code', true)).toBe('commands');
    expect(nextScope([], 'all')).toBe('all');
  });
});

describe('the lines of a file beside the list', () => {
  const file = Array.from({ length: 118 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

  it('shows the found line ninth, with the lines around it, and how long the file is', () => {
    const stretch = linesAround(file, 42);
    expect(stretch.total).toBe(118);
    expect(stretch.first).toBe(34);
    expect(stretch.lines).toHaveLength(LOOK_LINES);
    expect(stretch.lines[8]).toBe('line 42');
    expect(stretch.lines.at(-1)).toBe('line 52');
  });

  it('starts at the top for a line near it, or without a line', () => {
    expect(linesAround(file, 3).first).toBe(1);
    expect(linesAround(file).lines[0]).toBe('line 1');
  });

  it('stays inside the file near its end', () => {
    const stretch = linesAround(file, 117);
    expect(stretch.first).toBe(100);
    expect(stretch.lines.at(-1)).toBe('line 118');
  });

  it('reads a short file whole, a file without a last line break, Windows endings and an empty file', () => {
    expect(linesAround('a\r\nb\r\n', 2)).toEqual({ first: 1, lines: ['a', 'b'], total: 2 });
    expect(linesAround('one', 1)).toEqual({ first: 1, lines: ['one'], total: 1 });
    expect(linesAround('a\n\n')).toEqual({ first: 1, lines: ['a', ''], total: 2 });
    expect(linesAround('')).toEqual({ first: 1, lines: [], total: 0 });
  });
});

describe('marks in a line', () => {
  it('marks every place of the words, in any case', () => {
    expect(everyPlace('fetch_orders(Order)', 'order')).toEqual([6, 7, 8, 9, 10, 13, 14, 15, 16, 17]);
    expect(everyPlace('aaa', 'aa')).toEqual([0, 1]);
    expect(everyPlace('nothing here', 'order')).toEqual([]);
    expect(everyPlace('anything', '')).toEqual([]);
  });
  it('counts characters, not halves of them', () => {
    expect(everyPlace('😀 orders', 'ord')).toEqual([2, 3, 4]);
  });
});

describe('the issues the search looks through', () => {
  it('takes every project with a tracker, and the user’s own issues of Linear and Jira no project lists', () => {
    const found = issuesOf(
      [
        project('shop', 'github', [issue('#12', 'Login allows unlimited attempts')]),
        project('blog', 'linear', [issue('APP-1', 'Feed')]),
        project('none', 'none', []),
      ],
      {
        linear: {
          issues: [
            { ...issue('APP-1', 'Feed'), projectId: 'blog' },
            { ...issue('APP-7', 'Mine alone'), projectId: null },
          ],
          problem: null,
        },
        // The same name in another tracker is another issue.
        jira: { issues: [{ ...issue('APP-1', 'Invoices'), projectId: null }], problem: null },
      },
    );
    expect(found.map((one) => [one.key, one.projectId, one.host, one.source])).toEqual([
      ['#12', 'shop', 'github', undefined],
      ['APP-1', 'blog', 'linear', undefined],
      ['APP-7', null, 'linear', 'linear'],
      ['APP-1', null, 'jira', 'jira'],
    ]);
    expect(issuesOf([], { linear: null, jira: null })).toEqual([]);
  });

  it('finds an issue by words of its title, marked, or by the start of its key', () => {
    const login = { key: '#12', title: 'Login allows unlimited attempts' };
    expect(issueMarks(login, 'UNLIMITED')).toEqual([13, 14, 15, 16, 17, 18, 19, 20, 21]);
    expect(issueMarks(login, '12')).toEqual([]);
    expect(issueMarks(login, '#1')).toEqual([]);
    expect(issueMarks(login, '2')).toBeNull();
    expect(issueMarks({ key: 'APP-6180', title: 'Orders' }, 'app-61')).toEqual([]);
    expect(issueMarks({ key: 'APP-6180', title: 'Orders' }, '618')).toEqual([]);
    expect(issueMarks(login, 'logout')).toBeNull();
    expect(issueMarks(login, '  ')).toBeNull();
  });
});

describe('what the preview says of a task and a file', () => {
  it('takes the last thing the agent said', () => {
    const feed: FeedItem[] = [
      { kind: 'agent', text: 'First.', at: 1 },
      { kind: 'user', text: 'And?', edited: [], images: [], attached: [], at: 2 },
      { kind: 'agent', text: '  Done. One file changed.  ', at: 3 },
      { kind: 'agent', text: ' ', at: 4 },
    ];
    expect(lastSaid(feed)).toBe('Done. One file changed.');
    expect(lastSaid([])).toBeNull();
  });

  it('says who changed a file and how many lines', () => {
    expect(changedWords('Claude', 12, 0)).toBe('Claude changed 12 lines of it');
    expect(changedWords('Claude', 0, 1)).toBe('You changed 1 line of it');
    expect(changedWords('Codex', 2, 3)).toBe('Codex and you changed 5 lines of it');
    expect(changedWords('Codex', 0, 0)).toBe('It was changed');
  });
});
