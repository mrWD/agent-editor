import { describe, expect, it } from 'vitest';
import { endingOf, namesElsewhere, suggestion, usualEnding } from './newName';

describe('endingOf', () => {
  it('is what follows the last dot, with the dot', () => {
    expect(endingOf('wallet.py')).toBe('.py');
    expect(endingOf('a.test.ts')).toBe('.ts');
  });

  it('is nothing for a name without one', () => {
    for (const name of ['Makefile', '.env', 'odd.', '']) expect(endingOf(name)).toBeNull();
  });
});

describe('usualEnding', () => {
  it('is the ending most files of the folder have', () => {
    expect(usualEnding(['__init__.py', 'wallet.py', 'notes.md'])).toBe('.py');
    expect(usualEnding(['a.ts', 'b.md'])).toBe('.ts');
  });

  it('is nothing where no file has an ending', () => {
    expect(usualEnding(['Makefile', '.gitignore'])).toBeNull();
    expect(usualEnding([])).toBeNull();
  });
});

describe('namesElsewhere', () => {
  it('lists the names of other folders, the most used first, then the shorter', () => {
    const paths = [
      'app/api/v1/operations.py',
      'app/service/operations.py',
      'app/service/operators.py',
      'app/repository/wallet.py',
      'op.py',
    ];
    expect(namesElsewhere(paths, 'app/repository')).toEqual(['operations.py', 'op.py', 'operators.py']);
    expect(namesElsewhere(paths, '')).toEqual(['operations.py', 'wallet.py', 'operators.py']);
  });
});

describe('suggestion', () => {
  const inFolder = ['__init__.py', 'wallet.py'];
  const elsewhere = ['operations.py', '__init__.py', 'wallets.py', 'schemas.py'];

  it('adds the ending of the folder to the first letters of a name', () => {
    expect(suggestion('o', inFolder, '.py', elsewhere)).toBe('.py');
    expect(suggestion('op', inFolder, '.py', elsewhere)).toBe('.py');
  });

  it('gives the rest of a name used elsewhere from the third letter on', () => {
    expect(suggestion('ope', inFolder, '.py', elsewhere)).toBe('rations.py');
    expect(suggestion('Ope', inFolder, '.py', elsewhere)).toBe('rations.py');
    expect(suggestion('sch', inFolder, '.py', elsewhere)).toBe('emas.py');
  });

  it('falls back to the ending when no name elsewhere begins that way', () => {
    expect(suggestion('operation', inFolder, '.py', ['operation.py'])).toBe('.py');
    expect(suggestion('transfer', inFolder, '.py', elsewhere)).toBe('.py');
  });

  it('does not suggest a name the folder has already', () => {
    expect(suggestion('__in', inFolder, '.py', elsewhere)).toBe('.py');
    expect(suggestion('wal', inFolder, '.py', elsewhere)).toBe('lets.py');
  });

  it('says nothing once a dot is typed, for a path, and for nothing at all', () => {
    for (const typed of ['operation.', 'operation.j', '.env', 'a/b', '', 'ope ']) {
      expect(suggestion(typed, inFolder, '.py', elsewhere)).toBe('');
    }
  });

  it('adds nothing to a name that is whole without an ending, and nothing where the folder has no usual ending', () => {
    expect(suggestion('Makefile', inFolder, '.py', [])).toBe('');
    expect(suggestion('LICENSE', inFolder, '.py', [])).toBe('');
    expect(suggestion('notes', inFolder, null, [])).toBe('');
  });
});
