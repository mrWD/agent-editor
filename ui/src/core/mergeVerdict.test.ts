import { describe, expect, it } from 'vitest';
import { mergeWords, verdictOf } from './mergeVerdict';

const green = {
  draft: false,
  mergeable: true as boolean | null,
  checks: { state: 'passed' as const, passed: 1, failed: 0, pending: 0 },
  review: 'none' as const,
};

describe('verdictOf', () => {
  it('names the one thing that stands in the way first: a draft before everything else', () => {
    const draft = verdictOf({ ...green, draft: true, mergeable: false }, { failed: 2 }, false, 'GitLab', 'main');
    expect(draft).toMatchObject({ tone: 'bad', title: 'Can’t merge yet: it is a draft', fix: 'ready' });
    const here = verdictOf({ ...green, mergeable: false }, { failed: 2 }, false, 'GitLab', 'main');
    expect(here).toMatchObject({ tone: 'bad', title: 'Can’t merge yet: 2 checks failed here', fix: 'checks' });
    expect(verdictOf({ ...green, mergeable: false }, null, false, 'GitLab', 'main').title).toBe(
      'Can’t merge yet: it conflicts with main',
    );
    const failed = { ...green, checks: { state: 'failed' as const, passed: 3, failed: 1, pending: 0 } };
    expect(verdictOf(failed, null, false, 'GitHub', 'main').title).toBe('Can’t merge yet: 1 check failed on GitHub');
    expect(verdictOf({ ...green, review: 'changes_requested' }, null, false, 'GitHub', 'main').title).toBe(
      'Can’t merge yet: changes were asked for',
    );
    const manual = { ...green, checks: { state: 'waiting' as const, passed: 0, failed: 0, pending: 1 } };
    expect(verdictOf(manual, null, false, 'GitLab', 'main')).toMatchObject({
      tone: 'bad',
      title: 'Can’t merge yet: a manual job waits on GitLab',
    });
  });

  it('says what it waits for when nobody has to act', () => {
    const running = { ...green, checks: { state: 'pending' as const, passed: 1, failed: 0, pending: 2 } };
    expect(verdictOf(running, null, false, 'GitHub', 'main')).toMatchObject({
      tone: 'wait',
      title: 'Waiting for the checks on GitHub',
      hint: '2 are still running. Merge by itself takes over from here.',
    });
    expect(verdictOf(green, { running: 1 }, true, 'GitHub', 'main')).toMatchObject({
      tone: 'wait',
      hint: '1 check is still running on this computer.',
    });
    expect(verdictOf({ ...green, mergeable: null }, null, false, 'GitLab', 'main').title).toBe('Waiting for GitLab');
  });

  it('is ready when the core says so, and warns of a review the host still asks for', () => {
    expect(verdictOf(green, { failed: 0, running: 0 }, true, 'GitHub', 'main')).toEqual({
      tone: 'ready',
      title: 'Ready to merge',
      hint: 'Nothing stands in the way.',
    });
    expect(verdictOf({ ...green, review: 'review_required' }, null, true, 'GitHub', 'main').hint).toBe(
      'GitHub still asks for a review: it may refuse the merge without one.',
    );
  });
});

describe('mergeWords', () => {
  it('says in one line what the merge does', () => {
    expect(mergeWords({ squash: true, deleteBranch: true, archive: true })).toBe(
      'Squash · delete branch · archive task',
    );
    expect(mergeWords({ squash: false, deleteBranch: false, archive: false })).toBe(
      'Merge commit · keep branch · keep task',
    );
  });
});
