import { describe, expect, it } from 'vitest';
import { gitMarks } from './gitMarks';

const file = (path: string, kind: 'modified' | 'added' | 'deleted', conflict = false) => ({ path, kind, conflict });

describe('what git says of the files in the tree', () => {
  it('a new file, a changed one and one in conflict each get their mark', () => {
    const marks = gitMarks([file('a.py', 'added'), file('b.py', 'modified'), file('c.py', 'modified', true)]);
    expect([...marks.files]).toEqual([
      ['a.py', 'added'],
      ['b.py', 'modified'],
      ['c.py', 'conflict'],
    ]);
    expect(marks.folders.size).toBe(0);
  });

  it('every folder above a file takes its mark', () => {
    const marks = gitMarks([file('app/api/v1/users.py', 'added')]);
    expect([...marks.folders]).toEqual([
      ['app', 'added'],
      ['app/api', 'added'],
      ['app/api/v1', 'added'],
    ]);
  });

  it('a folder with several shows the one that most needs looking at', () => {
    const marks = gitMarks([
      file('app/new.py', 'added'),
      file('app/api/changed.py', 'modified'),
      file('app/api/v1/torn.py', 'modified', true),
      file('lib/new.py', 'added'),
    ]);
    expect(marks.folders.get('app')).toBe('conflict');
    expect(marks.folders.get('app/api')).toBe('conflict');
    expect(marks.folders.get('lib')).toBe('added');
    // The order the files come in does not matter.
    const other = gitMarks([file('app/api/v1/torn.py', 'modified', true), file('app/new.py', 'added')]);
    expect(other.folders.get('app')).toBe('conflict');
  });

  it('a deleted file has no row to mark, but its folders say something changed', () => {
    const marks = gitMarks([file('app/gone.py', 'deleted')]);
    expect(marks.files.size).toBe(0);
    expect(marks.folders.get('app')).toBe('modified');
  });

  it('nothing changed, nothing marked', () => {
    expect(gitMarks([])).toEqual({ files: new Map(), folders: new Map() });
  });
});
