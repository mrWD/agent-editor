import { describe, expect, it } from 'vitest';
import {
  apartFrom,
  fixChecksPrompt,
  gateOf,
  initials,
  issueFrom,
  issueTone,
  linkPlace,
  listed,
  noteAbout,
  notesWords,
  peopleLines,
  pictureFrom,
  pipelineFailed,
  requestKind,
  requestName,
  requestStands,
  reviewWords,
  standingOf,
  standingOfDetail,
  startedWords,
  waitingOf,
  type DetailNote,
} from './details';
import type { CiInfo, CiJob, CiReview, CiState } from './ci';

const note = (kind: DetailNote['kind'], about = ''): DetailNote => ({ author: 'Ann', at: 1, body: '', kind, about });

describe('an issue or a request in full', () => {
  it('lists who is on it, a piece for each kind', () => {
    expect(listed([])).toBe('');
    expect(listed(['Ann'])).toBe('Ann');
    expect(listed(['Ann', 'Bob'])).toBe('Ann and Bob');
    expect(listed(['Ann', 'Bob', 'Cy'])).toBe('Ann, Bob and Cy');
    expect(peopleLines({ author: 'Ann', assignees: ['Bob'], reviewers: ['Cy', 'Dee'] })).toEqual([
      'Opened by Ann',
      'Assigned to Bob',
      'Cy and Dee review',
    ]);
    expect(peopleLines({ author: '', assignees: [], reviewers: ['Cy'] })).toEqual(['Cy reviews']);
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

describe('what the panels say in a line', () => {
  it('says who opened an issue, who has it and whose it is', () => {
    const of = (key: string, source: 'linear' | 'jira' | 'github', assignees: string[]) =>
      issueFrom({ author: 'Ann', assignees, key, source }, 'shop');
    expect(of('APP-6226', 'linear', ['Bob'])).toBe('Ann opened it · assigned to Bob · team APP');
    expect(of('PAY-7', 'jira', [])).toBe('Ann opened it · nobody is assigned · project PAY');
    expect(of('#12', 'github', ['Bob'])).toBe('Ann opened it · assigned to Bob · shop');
  });

  it('colours the state of an issue by the words trackers use for it', () => {
    expect(['In Progress', 'In Review', 'Done', 'closed', 'Todo', 'open'].map(issueTone)).toEqual([
      'going',
      'going',
      'ready',
      'ready',
      'wait',
      'wait',
    ]);
  });

  it('says how the request of an issue stands', () => {
    const known = (over: object, ready = false) => ({
      request: {
        state: 'open' as const,
        draft: false,
        mergeable: true,
        checks: { state: 'passed' as const, failed: 0 },
        review: 'none' as const,
        ...over,
      },
      ready,
    });
    expect(requestStands(known({ checks: { state: 'failed', failed: 1 }, draft: true }))).toBe('fails a check');
    expect(requestStands(known({ checks: { state: 'failed', failed: 3 } }))).toBe('fails 3 checks');
    expect(requestStands(known({ draft: true }))).toBe('is a draft');
    expect(requestStands(known({ state: 'merged' }))).toBe('is merged');
    expect(requestStands(known({}, true))).toBe('is ready to merge');
    expect(requestStands(known({ review: 'review_required' }))).toBe('waits for a review');
  });

  it('says how the review stands, by whom, and how many threads are open', () => {
    const who = { reviewers: ['Jonas'], approvedBy: [] as string[], threads: 2 };
    expect(reviewWords('review_required', who)).toBe('Waits for Jonas · 2 threads open');
    expect(reviewWords('approved', { ...who, approvedBy: ['Ann'], threads: 0 })).toBe('Approved by Ann');
    expect(reviewWords('none', { ...who, approvedBy: ['Ann'], threads: 1 })).toBe(
      'Not required · approved by Ann · 1 thread open',
    );
  });

  it('gives a person two letters and a link the name of its place', () => {
    expect([initials('Jonas Berg'), initials('ann'), initials('mary-jane.w'), initials('')]).toEqual([
      'JB',
      'A',
      'MJ',
      '',
    ]);
    expect(linkPlace('https://www.figma.com/file/1')).toBe('Figma');
    expect(linkPlace('https://gitlab.example.com/g/shop')).toBe('GitLab');
    // Only the place itself has its name, not an address that merely holds it.
    expect(linkPlace('https://notfigma.com/x')).toBe('notfigma.com');
    expect(linkPlace('not an address')).toBe('');
  });

  it('does not list a comment on a line twice', () => {
    const open = [{ path: 'src/limit.ts', body: 'Too many.' }];
    const same = { ...note('comment', 'src/limit.ts'), body: 'Too many. ' };
    const other = { ...note('comment', 'src/limit.ts'), body: 'Settled.' };
    const whole = { ...note('comment'), body: 'Too many.' };
    expect(apartFrom([same, other, whole], open)).toEqual([other, whole]);
  });
});

describe('a request and its merge', () => {
  const checks = (
    state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed',
    passed = 0,
    failed = 0,
    pending = 0,
  ) => ({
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
    const manual = gateOf({ mergeable: true, checks: checks('waiting', 0, 0, 1), review: 'none' }, 'GitLab');
    expect([manual[1].state, manual[1].note]).toEqual(['wait', 'A manual job waits for someone to start it']);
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
    checks: {
      state: 'passed' as 'none' | 'pending' | 'waiting' | 'passed' | 'failed',
      passed: 4,
      failed: 0,
      pending: 0,
    },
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
      'failed',
      'Failed',
      '2 checks fail here',
    ]);
    expect(standingOf({ ...green, mergeable: false }, null, false, 'GitLab', 'develop').title).toBe(
      'Conflicts with develop',
    );
    const failed = { ...green, checks: { state: 'failed' as const, passed: 3, failed: 1, pending: 0 } };
    expect(standingOf(failed, null, false, 'GitHub', 'main').title).toBe('1 check fails on GitHub');
    // The pipeline knows the jobs by name, and they are named while they are few.
    const named = (jobs: string[]) => standingOf(failed, null, false, 'GitHub', 'main', null, jobs).title;
    expect(named(['e2e'])).toBe('The e2e job failed. It cannot merge until it passes.');
    expect(named(['e2e', 'lint'])).toBe('The e2e and lint jobs failed. It cannot merge until they pass.');
    expect(named(['a', 'b', 'c'])).toBe('3 jobs failed. It cannot merge until they pass.');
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

describe('the jobs of a request that wait for a person', () => {
  const job = (name: string, state: CiState, allowedToFail = false): CiJob => ({
    id: name,
    name,
    stage: '',
    state,
    url: `https://ci.example/${name}`,
    allowedToFail,
  });
  const info = (host: string, jobs: CiJob[], reviews: CiReview[] = []): CiInfo => ({
    host,
    branch: 'task/limit',
    pipeline: {
      state: 'manual',
      commit: '01234567',
      runs: [{ id: '31', name: 'Deploy', state: 'manual', url: 'https://ci.example/run/31', jobs, reviews }],
    },
    can: {
      runNew: host === 'GitLab',
      playJob: host === 'GitLab',
      cancelJob: host === 'GitLab',
      cancelRun: true,
      retryRun: true,
      retryJob: true,
      retryFailed: true,
    },
  });
  it('that failed are named on the line of the pipeline, and the others counted', () => {
    const jobs = [job('e2e', 'failed'), job('lint', 'passed'), job('docs', 'skipped')];
    expect(pipelineFailed(info('GitHub', jobs))).toBe('e2e failed · 1 passed, 1 skipped');
    expect(pipelineFailed(info('GitHub', [job('e2e', 'failed')]))).toBe('e2e failed');
    // One that may fail does not fail the pipeline.
    expect(pipelineFailed(info('GitLab', [job('flaky', 'failed', true)]))).toBe('');
    expect(pipelineFailed(null)).toBe('');
  });

  const passed = Array.from({ length: 41 }, (_, at) => job(`unit ${at}`, 'passed'));
  const manual = (count: number, allowedToFail = true) =>
    Array.from({ length: count }, (_, at) => job(`deploy ${at}`, 'manual', allowedToFail));

  it('on GitLab are manual jobs, started all at once with a second press', () => {
    const waits = waitingOf(info('GitLab', [...passed, ...manual(6)]))!;
    expect([waits.words, waits.rest, waits.label, waits.act]).toEqual([
      '6 manual jobs wait',
      '41 passed',
      'Start all 6',
      'start',
    ]);
    expect(waits.hint).toBe('Starts the 6 manual jobs on GitLab. One may deploy, so it takes a second press.');
    // A manual job that may fail does not hold the merge back; one that may not does.
    expect(waits.holds).toBe(false);
    expect(waitingOf(info('GitLab', manual(1, false)))).toMatchObject({
      words: '1 manual job waits',
      rest: '',
      label: 'Start it',
      holds: true,
    });
    expect(waitingOf(info('GitLab', passed))).toBeNull();
    expect(waitingOf(null)).toBeNull();
  });

  it('on GitHub wait for an approval: the user gives it where GitHub says they may, else it is left to the reviewers', () => {
    const production = (canApprove: boolean): CiReview => ({
      id: '161',
      environment: 'production',
      canApprove,
      reviewers: ['jonas', 'Platform'],
    });
    const mine = waitingOf(info('GitHub', [...passed, ...manual(2, false)], [production(true)]))!;
    expect([mine.words, mine.rest, mine.label, mine.act, mine.url]).toEqual([
      '2 jobs wait for approval of production',
      '41 passed',
      'Approve and deploy',
      'approve',
      null,
    ]);
    const theirs = waitingOf(info('GitHub', manual(1, false), [production(false)]))!;
    expect([theirs.words, theirs.act, theirs.url]).toEqual([
      '1 job waits for jonas and Platform to approve production',
      null,
      'https://ci.example/run/31',
    ]);
  });

  it('stand before the merge at the head of the panel when they hold it back', () => {
    const request = {
      state: 'open' as const,
      draft: false,
      mergeable: true,
      checks: { state: 'passed' as const, passed: 41, failed: 0, pending: 0 },
      review: 'none' as const,
    };
    const head = (waiting: ReturnType<typeof waitingOf>) => {
      const said = standingOf(request, null, true, 'GitLab', 'main', waiting);
      return [said.tone, said.title];
    };
    expect(head(waitingOf(info('GitLab', [...passed, ...manual(6, false)])))).toEqual([
      'bad',
      '6 manual jobs wait for you',
    ]);
    // Manual jobs that may fail hold nothing back: it is ready, and the line of the checks still offers them.
    expect(head(waitingOf(info('GitLab', [...passed, ...manual(6)])))).toEqual(['ready', 'Ready to merge']);
    const review = (canApprove: boolean): CiReview[] => [
      { id: '161', environment: 'production', canApprove, reviewers: ['jonas'] },
    ];
    expect(head(waitingOf(info('GitHub', manual(2, false), review(true))))).toEqual([
      'bad',
      '2 jobs wait for your approval',
    ]);
    expect(head(waitingOf(info('GitHub', manual(1, false), review(false))))).toEqual([
      'wait',
      '1 job waits for an approval',
    ]);
  });

  it('says what came of starting them, and what the host refused in its words', () => {
    expect(startedWords({ started: ['a', 'b', 'c'], refused: [] }, 'GitLab')).toEqual({
      tone: 'good',
      words: 'Started 3 jobs on GitLab',
    });
    const refused = [
      { name: 'deploy-prod', said: '403 Forbidden.' },
      { name: 'deploy-eu', said: '403 Forbidden.' },
    ];
    expect(startedWords({ started: ['smoke'], refused }, 'GitLab')).toEqual({
      tone: 'bad',
      words: 'Started 1 job on GitLab; GitLab refused deploy-prod and deploy-eu: 403 Forbidden',
    });
    expect(startedWords({ started: ['production'], refused: [] }, 'GitHub').words).toBe(
      'Approved production on GitHub',
    );
  });
});

describe('what the agent is told when the checks of its request failed', () => {
  it('names the jobs that failed, with their stage and their page', () => {
    expect(
      fixChecksPrompt(
        [{ name: 'e2e_gate', stage: 'test', url: 'https://gitlab.example.com/j/1' }],
        'merge request',
        'GitLab',
      ),
    ).toBe(
      "A job of the merge request's pipeline failed on GitLab:\n\n- `e2e_gate` (test): https://gitlab.example.com/j/1\n\nRead their logs, find out why, fix it, commit and push. Say in a sentence what was wrong and what you changed.",
    );
    const two = fixChecksPrompt(
      [
        { name: 'lint', stage: '', url: '' },
        { name: 'unit', stage: '', url: 'https://github.com/x/y/runs/2' },
      ],
      'pull request',
      'GitHub',
    );
    expect(two).toContain("2 jobs of the pull request's pipeline failed on GitHub:");
    expect(two).toContain('- `lint`\n- `unit`: https://github.com/x/y/runs/2');
  });

  it('gives the end of a log as the job printed it, and nothing in the log ends its fence', () => {
    const said = fixChecksPrompt(
      [
        { name: 'e2e', stage: 'test', url: 'https://ci.example/1', log: 'expected 5\n```\nreceived 6\n' },
        { name: 'lint', stage: '', url: '', log: '  \n' },
      ],
      'merge request',
      'GitLab',
    );
    expect(said).toContain(
      'The end of the log of `e2e`, as the job printed it:\n\n````\nexpected 5\n```\nreceived 6\n````',
    );
    expect(said).not.toContain('The end of the log of `lint`');
  });

  it('says only that they failed when the pipeline is not known', () => {
    expect(fixChecksPrompt([], 'pull request', 'GitHub')).toBe(
      'The checks of the pull request failed on GitHub. Find out which failed and why, fix it, commit and push. Say in a sentence what was wrong and what you changed.',
    );
  });
});
