import { describe, expect, it } from 'vitest';
import { fileIn, fileOfLink } from './links';

describe('the file a link leads to', () => {
  it('is read however the agent wrote where it is', () => {
    expect(fileOfLink('/Users/me/app/repository/wallets.py:10')).toEqual({
      path: '/Users/me/app/repository/wallets.py',
      line: 10,
    });
    expect(fileOfLink('app/repository/wallets.py')).toEqual({ path: 'app/repository/wallets.py', line: undefined });
    expect(fileOfLink('./src/limiter.ts:12:3')).toEqual({ path: 'src/limiter.ts', line: 12 });
    expect(fileOfLink('src/limiter.ts#L3-L9')).toEqual({ path: 'src/limiter.ts', line: 3 });
    expect(fileOfLink('src/limiter.ts#L7C2')).toEqual({ path: 'src/limiter.ts', line: 7 });
    expect(fileOfLink('main.py:4')).toEqual({ path: 'main.py', line: 4 });
    expect(fileOfLink('docs/My%20notes.md')).toEqual({ path: 'docs/My notes.md', line: undefined });
    expect(fileOfLink('file:///Users/me/app/main.py')).toEqual({ path: '/Users/me/app/main.py', line: undefined });
    expect(fileOfLink('file:///C:/app/main.py:8')).toEqual({ path: 'C:/app/main.py', line: 8 });
    expect(fileOfLink('C:\\app\\main.py')).toEqual({ path: 'C:\\app\\main.py', line: undefined });
  });

  it('is none for a link out of the app or to a place on the page', () => {
    expect(fileOfLink('https://alembic.sqlalchemy.org/en/latest/tutorial.html')).toBeNull();
    expect(fileOfLink('mailto:someone@example.com')).toBeNull();
    expect(fileOfLink('tel:123')).toBeNull();
    expect(fileOfLink('localhost:3000')).toBeNull();
    expect(fileOfLink('#usage')).toBeNull();
    expect(fileOfLink('')).toBeNull();
  });
});

describe('a file named in backticks', () => {
  it('is a path with a folder, or a bare name with a known ending, and may name a line', () => {
    expect(fileIn('src/limiter.ts:12')).toEqual({ path: 'src/limiter.ts', line: 12 });
    expect(fileIn('main.py:4')).toEqual({ path: 'main.py', line: 4 });
    expect(fileIn('limit')).toBeNull();
    expect(fileIn('npm run check')).toBeNull();
  });
});
