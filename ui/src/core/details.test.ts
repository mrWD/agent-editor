import { describe, expect, it } from 'vitest';
import {
  gateOf,
  listed,
  noteAbout,
  notesWords,
  peopleLines,
  pictureFrom,
  requestKind,
  requestName,
  standingOf,
  standingOfDetail,
  type DetailNote,
} from './details';

const note = (kind: DetailNote['kind'], about = ''): DetailNote => ({ author: 'Ann', at: 1, body: '', kind, about });

describe('an issue or a request in full', () => {
  it('lists who is on it, a line for each kind', () => {
    expect(listed([])).toBe('');
    expect(listed(['Ann'])).toBe('Ann');
    expect(listed(['Ann', 'Bob'])).toBe('Ann and Bob');
    expect(listed(['Ann', 'Bob', 'Cy'])).toBe('Ann, Bob and Cy');
    expect(peopleLines({ author: 'Ann', assignees: ['Bob'], reviewers: ['Cy', 'Dee'] })).toEqual([
      'Opened by Ann',
      'Assigned to Bob',
      'Review asked of Cy and Dee',
    ]);
    expect(peopleLines({ author: '', assignees: [], reviewers: [] })).toEqual([]);
  });

  it('counts what was written under it', () => {
    expect(notesWords([])).toBe('Nobody has written under it');
    expect(notesWords([note('comment')])).toBe('1 comment');
    expect(notesWords([note('comment'), note('comment'), note('review', 'approved')])).toBe('2 comments and 1 review');
    expect(noteAbout(note('review', 'asked for changes'))).toBe('asked for changes');
    expect(noteAbout(note('comment', 'src/limit.ts'))).toBe('on src/limit.ts');
    expect(noteAbout(note('comment'))).toBe('');
  });

  it('shows a picture through the core, with the address written out', () => {
    expect(pictureFrom('p 1')('/uploads/abc/shot 1.png?x=1&y=2')).toBe(
      '/api/tracker/picture?project=p%201&src=%2Fuploads%2Fabc%2Fshot%201.png%3Fx%3D1%26y%3D2',
    );
  });
});

describe('a request and its merge', () => {
  const checks = (state: 'none' | 'pending' | 'passed' | 'failed', passed = 0, failed = 0, pending = 0) => ({
    state,
    passed,
    failed,
    pending,
  });

  it('says what stands before the merge, in three lines', () => {
    const ready = gateOf({ mergeable: true, checks: checks('passed', 4), review: 'approved' }, 'GitHub');
    expect(ready.map((gate) => [gate.title, gate.state, gate.note])).toEqual([
      ['Conflicts', 'good', 'None'],
      ['Checks', 'good', '4 passed'],
      ['Review', 'good', 'Approved'],
    ]);
    const stuck = gateOf(
      { mergeable: false, checks: checks('failed', 2, 1, 3), review: 'changes_requested' },
      'GitLab',
    );
    expect(stuck.map((gate) => [gate.state, gate.note])).toEqual([
      ['bad', 'It conflicts with its target. Update the branch.'],
      ['bad', '2 passed, 1 failed, 3 running'],
      ['bad', 'Changes were asked for'],
    ]);
    const waiting = gateOf({ mergeable: null, checks: checks('none'), review: 'review_required' }, 'GitLab');
    expect(waiting.map((gate) => [gate.state, gate.note])).toEqual([
      ['wait', 'GitLab is still working it out'],
      ['good', 'This project runs no checks on requests'],
      ['wait', 'Waiting for a review'],
    ]);
  });

  it('is called the way its host calls it', () => {
    expect(requestName({ number: 128, url: 'https://github.com/x/shop/pull/128' })).toBe('PR #128');
    expect(requestName({ number: 48, url: 'https://gitlab.example.com/g/shop/-/merge_requests/48' })).toBe('MR !48');
  });
});

describe('what the head of a panel says first', () => {
  const green = {
    state: 'open' as 'open' | 'merged' | 'closed',
    draft: false,
    mergeable: true as boolean | null,
    checks: { state: 'passed' as 'none' | 'pending' | 'passed' | 'failed', passed: 4, failed: 0, pending: 0 },
    review: 'none' as 'approved' | 'changes_requested' | 'review_required' | 'none',
  };
  const said = (standing: { tone: string; chip: string; title: string }) => [
    standing.tone,
    standing.chip,
    standing.title,
  ];

  it('says what the request waits for, a draft before everything else', () => {
    const draft = standingOf({ ...green, draft: true, mergeable: false }, { failed: 2 }, false, 'GitLab', 'main');
    expect(said(draft)).toEqual(['bad', 'Draft', 'Waits for you to mark it as ready']);
    expect(draft.hint).toBe('A draft cannot merge. Reviewers are told about it once it is ready.');
    expect(said(standingOf({ ...green, mergeable: false }, { failed: 2 }, false, 'GitLab', 'main'))).toEqual([
      'bad',
      'Can’t merge',
      '2 checks fail here',
    ]);
    expect(standingOf({ ...green, mergeable: false }, null, false, 'GitLab', 'develop').title).toBe(
      'Conflicts with develop',
    );
    const failed = { ...green, checks: { state: 'failed' as const, passed: 3, failed: 1, pending: 0 } };
    expect(standingOf(failed, null, false, 'GitHub', 'main').title).toBe('1 check fails on GitHub');
    expect(standingOf({ ...green, review: 'changes_requested' }, null, false, 'GitHub', 'main').title).toBe(
      'Waits for the changes reviewers asked for',
    );
  });

  it('says what is still on its way, and when nothing stands in the way', () => {
    const running = { ...green, checks: { state: 'pending' as const, passed: 1, failed: 0, pending: 2 } };
    expect(said(standingOf(running, null, false, 'GitHub', 'main'))).toEqual([
      'wait',
      'Waiting',
      'Waits for the checks on GitHub',
    ]);
    expect(standingOf(running, null, false, 'GitHub', 'main').hint).toBe('2 are still running.');
    expect(standingOf(green, { running: 1 }, false, 'GitHub', 'main').title).toBe('Waits for the checks here');
    expect(standingOf(green, null, false, 'GitLab', 'main').title).toBe('Waits for GitLab');
    expect(said(standingOf(green, null, true, 'GitHub', 'main'))).toEqual(['ready', 'Ready', 'Ready to merge']);
    expect(standingOf({ ...green, review: 'review_required' }, null, true, 'GitHub', 'main').hint).toBe(
      'GitHub still asks for a review: it may refuse the merge without one.',
    );
    expect(said(standingOf({ ...green, state: 'merged' }, null, false, 'GitHub', 'main'))).toEqual([
      'ready',
      'Merged',
      'Merged',
    ]);
    expect(standingOf({ ...green, state: 'closed', draft: true }, null, false, 'GitHub', 'main').title).toBe(
      'Closed without merging',
    );
  });

  it('says less of a request no task here is on: only what the tracker said of it as a whole', () => {
    const request = { source: 'github' as const, state: 'open', draft: false, reviewers: [] as string[] };
    expect(said(standingOfDetail(request))).toEqual(['wait', 'Open', 'Open on GitHub']);
    expect(standingOfDetail(request).hint).toBe(
      'No task here is on its branch: whether it can merge is said on GitHub.',
    );
    expect(standingOfDetail({ ...request, reviewers: ['cy', 'dee'] }).title).toBe('Waits for a review by cy and dee');
    expect(said(standingOfDetail({ ...request, draft: true }))).toEqual([
      'bad',
      'Draft',
      'Waits to be marked as ready',
    ]);
    expect(standingOfDetail({ ...request, source: 'gitlab', state: 'merged' }).title).toBe('Merged');
    expect(standingOfDetail({ ...request, state: 'closed' }).title).toBe('Closed without merging');
    expect([requestKind('github'), requestKind('gitlab')]).toEqual(['Pull request', 'Merge request']);
  });
});
