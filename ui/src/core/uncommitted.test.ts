import { describe, expect, it } from 'vitest';
import { changedBy, groupsOf, intoTheCommit, tickedOf } from './uncommitted';

describe('who changed a file that is not committed', () => {
  it('goes by the marked lines: the agent, you, both, or nobody marked', () => {
    expect(changedBy({ agentLines: 3, yourLines: 0 })).toBe('agent');
    expect(changedBy({ agentLines: 0, yourLines: 2 })).toBe('you');
    expect(changedBy({ agentLines: 1, yourLines: 1 })).toBe('both');
    // Kept after a review, not text, or not known to the marks at all.
    expect(changedBy({ agentLines: 0, yourLines: 0 })).toBe('unmarked');
    expect(changedBy(undefined)).toBe('unmarked');
  });

  it('lists the groups that hold a file, the agent first and the files nobody marked last', () => {
    const who = { 'a.ts': 'you', 'b.ts': 'unmarked', 'c.ts': 'agent', 'd.ts': 'you' } as const;
    expect(groupsOf(Object.keys(who), (path) => who[path as keyof typeof who])).toEqual(['agent', 'you', 'unmarked']);
    expect(groupsOf([], () => 'agent')).toEqual([]);
  });
});

describe('how much goes into the commit', () => {
  it('is all for a folder only when every file under it goes in whole', () => {
    expect(tickedOf(['all', 'all'])).toBe('all');
    expect(tickedOf(['all', 'some'])).toBe('some');
    expect(tickedOf(['all', 'none'])).toBe('some');
    expect(tickedOf(['some'])).toBe('some');
    expect(tickedOf(['none', 'none'])).toBe('none');
  });

  it('says how many of the files go in', () => {
    expect(intoTheCommit(3, 3)).toBe('All 3 go into the commit');
    expect(intoTheCommit(2, 3)).toBe('2 of 3 go into the commit');
    expect(intoTheCommit(0, 3)).toBe('None of the 3 go into the commit');
    expect(intoTheCommit(1, 1)).toBe('It goes into the commit');
    expect(intoTheCommit(0, 1)).toBe('It stays out of the commit');
  });
});
