import { describe, expect, it } from 'vitest';
import { readShownAs, SHOWN_AS_FIRST, shownAsKey } from './views';

describe('how Home and Issues show their things', () => {
  it('reads back a kept choice, and gives each screen its own first way for anything else', () => {
    expect(readShownAs('list', 'home')).toBe('list');
    expect(readShownAs('board', 'issues')).toBe('board');
    expect(readShownAs(null, 'home')).toBe(SHOWN_AS_FIRST.home);
    expect(readShownAs('grid', 'issues')).toBe(SHOWN_AS_FIRST.issues);
    expect(SHOWN_AS_FIRST).toEqual({ home: 'board', issues: 'list' });
  });

  it('keeps each screen under a name of its own', () => {
    expect(shownAsKey('home')).not.toBe(shownAsKey('issues'));
  });
});
