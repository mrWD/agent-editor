import { describe, expect, it } from 'vitest';
import { applyEvent, inTask, type Task, type TaskInfo } from './store';

function task(): Task {
  const info: TaskInfo = {
    id: 't1',
    projectId: 'p1',
    title: 'A task',
    agentId: 'mock',
    cwd: '/tmp',
    branch: null,
    createdAt: 0,
    seenSeq: -1,
    state: 'idle',
  };
  return { info, feed: [], lastSeq: -1, lastAt: 0, changed: [], usage: null, spentBefore: 0 };
}

let seq = 0;
/** Wraps an event the way the core does, with the next number. */
function numbered(body: Record<string, unknown>) {
  return { ...body, seq: seq++, at: 1000 + seq };
}
function update(body: Record<string, unknown>) {
  return numbered({ type: 'update', update: body });
}
function chunk(text: string) {
  return update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

describe('applying core events to a task', () => {
  it('counts the turns that are over, whether they ended well or with an error, and not the ones under way', () => {
    const t = task();
    seq = 0;
    applyEvent(t, numbered({ type: 'user_message', text: 'Hi' }));
    applyEvent(t, numbered({ type: 'state', state: 'running' }));
    expect(t.turnsOver ?? 0).toBe(0);
    applyEvent(t, numbered({ type: 'turn_end', stopReason: 'end_turn' }));
    expect(t.turnsOver).toBe(1);
    applyEvent(t, numbered({ type: 'error', message: 'The agent stopped' }));
    expect(t.turnsOver).toBe(2);
    // An event seen twice is applied once.
    applyEvent(t, { type: 'turn_end', stopReason: 'end_turn', seq: seq - 1 });
    expect(t.turnsOver).toBe(2);
  });

  it('glues answer chunks into one message and starts a new one after anything else', () => {
    const t = task();
    seq = 0;
    for (const event of [
      numbered({ type: 'user_message', text: 'Hi' }),
      chunk('Hello'),
      chunk(', world'),
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read a.ts',
        kind: 'read',
        status: 'in_progress',
      }),
      chunk('Done.'),
    ]) {
      applyEvent(t, event);
    }
    expect(t.feed.map((item) => item.kind)).toEqual(['user', 'agent', 'tool', 'agent']);
    expect(t.feed[1]).toMatchObject({ kind: 'agent', text: 'Hello, world' });
    expect(t.feed[3]).toMatchObject({ kind: 'agent', text: 'Done.' });
  });

  it('marks each entry with the number of the event that put it there, the first one for words that come in pieces', () => {
    const t = task();
    seq = 0;
    for (const event of [
      numbered({ type: 'state', state: 'running' }),
      numbered({ type: 'user_message', text: 'Hi' }),
      chunk('Hello'),
      chunk(', world'),
      numbered({ type: 'user_edit', path: 'a.ts' }),
    ]) {
      applyEvent(t, event);
    }
    expect(t.feed.map((item) => [item.kind, item.seq])).toEqual([
      ['user', 1],
      ['agent', 2],
      ['edit', 4],
    ]);
    // An event without a number (one the interface made itself) leaves its entry without one.
    applyEvent(t, { type: 'user_edit', path: 'b.ts', at: 5000 });
    expect(t.feed.at(-1)?.seq).toBeUndefined();
  });

  it('applies each event once, even when it is delivered twice', () => {
    const t = task();
    seq = 0;
    const first = chunk('once');
    applyEvent(t, first);
    applyEvent(t, first);
    expect(t.feed).toHaveLength(1);
    expect(t.feed[0]).toMatchObject({ text: 'once' });
    expect(t.lastSeq).toBe(0);
  });

  it('updates the newest tool call when an id is reused by a restarted agent', () => {
    const t = task();
    seq = 0;
    const call = () =>
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read a.ts',
        kind: 'read',
        status: 'in_progress',
      });
    applyEvent(t, call());
    applyEvent(t, update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'failed' }));
    applyEvent(t, call());
    applyEvent(t, update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' }));
    expect(t.feed.map((item) => (item.kind === 'tool' ? item.status : null))).toEqual(['failed', 'completed']);
  });

  it('keeps the file and the change a tool call carries', () => {
    const t = task();
    seq = 0;
    applyEvent(
      t,
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-2',
        title: 'Edit a.ts',
        kind: 'edit',
        status: 'pending',
        locations: [{ path: 'src/a.ts', line: 3 }],
        content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a\n', newText: 'b\n' }],
      }),
    );
    expect(t.feed[0]).toMatchObject({ kind: 'tool', path: 'src/a.ts', diff: { oldText: 'a\n', newText: 'b\n' } });
  });

  it('keeps what the core says it knows of a step once it is done: its lines and how a command ended', () => {
    const t = task();
    seq = 0;
    const call = (id: string, kind: string) =>
      update({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: id,
        kind,
        status: 'in_progress',
        locations: [{ path: '/tmp/src/a.ts' }],
      });
    applyEvent(t, call('edit-1', 'edit'));
    applyEvent(t, call('run-1', 'execute'));
    // While a step runs, nothing is known of what it came to.
    expect(t.feed).toMatchObject([
      { lines: [], ended: null },
      { lines: [], ended: null },
    ]);
    applyEvent(t, {
      ...update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed' }),
      step: { lines: [{ path: '/tmp/src/a.ts', added: 9, removed: 1 }] },
    });
    applyEvent(t, {
      ...update({ sessionUpdate: 'tool_call_update', toolCallId: 'run-1', status: 'failed' }),
      step: { ended: { passed: false, code: 1 } },
    });
    expect(t.feed).toMatchObject([
      { status: 'completed', lines: [{ path: 'src/a.ts', added: 9, removed: 1 }], ended: null },
      { status: 'failed', lines: [], ended: { passed: false, code: 1 } },
    ]);
    // A later update that says nothing of it leaves it as it was; one that is not understood is left out.
    applyEvent(t, update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', title: 'Edit a.ts' }));
    applyEvent(t, {
      ...update({ sessionUpdate: 'tool_call_update', toolCallId: 'run-1' }),
      step: { ended: { passed: 'yes' }, lines: [{ path: 3 }] },
    });
    applyEvent(t, {
      ...update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1' }),
      step: { lines: [{ path: '/tmp/src/a.ts', added: '9' }] },
    });
    expect(t.feed).toMatchObject([{ lines: [{ added: 9 }] }, { lines: [], ended: { passed: false, code: 1 } }]);
  });

  it('shows one plan per turn: a newer plan replaces it, the next turn gets its own', () => {
    const t = task();
    seq = 0;
    const plan = (status: string) => update({ sessionUpdate: 'plan', entries: [{ content: 'Read', status }] });
    applyEvent(t, numbered({ type: 'user_message', text: 'one' }));
    applyEvent(t, plan('pending'));
    applyEvent(t, plan('completed'));
    applyEvent(t, numbered({ type: 'user_message', text: 'two' }));
    applyEvent(t, plan('pending'));
    const plans = t.feed.filter((item) => item.kind === 'plan');
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({ entries: [{ content: 'Read', status: 'completed' }] });
  });

  it('marks a question answered with the option that was chosen', () => {
    const t = task();
    seq = 0;
    applyEvent(
      t,
      numbered({
        type: 'permission_request',
        requestId: 'r1',
        toolCall: { title: 'Edit a.ts', kind: 'edit' },
        options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
      }),
    );
    expect(t.feed[0]).toMatchObject({ kind: 'permission', answered: false, title: 'Edit a.ts' });
    applyEvent(t, numbered({ type: 'permission_resolved', requestId: 'r1', optionId: 'allow-once' }));
    expect(t.feed[0]).toMatchObject({ answered: true, chosen: 'allow-once' });
  });

  it('follows the state and says why a turn ended only when that is worth saying', () => {
    const t = task();
    seq = 0;
    applyEvent(t, numbered({ type: 'state', state: 'running' }));
    expect(t.info.state).toBe('running');
    applyEvent(t, numbered({ type: 'turn_end', stopReason: 'end_turn' }));
    expect(t.feed).toHaveLength(0);
    applyEvent(t, numbered({ type: 'turn_end', stopReason: 'cancelled' }));
    expect(t.feed[0]).toMatchObject({ kind: 'notice', text: 'You stopped this turn.' });
    applyEvent(t, numbered({ type: 'error', message: 'It broke' }));
    expect(t.feed[1]).toMatchObject({ kind: 'notice', tone: 'danger', text: 'It broke' });
  });

  it('shows files by their path inside the task, however the agent names them', () => {
    const t = task();
    seq = 0;
    applyEvent(
      t,
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-9',
        title: 'Edit /tmp/src/a.ts',
        kind: 'edit',
        status: 'pending',
        locations: [{ path: '/tmp/src/a.ts' }],
      }),
    );
    expect(t.feed[0]).toMatchObject({ kind: 'tool', path: 'src/a.ts', title: 'Edit src/a.ts' });
    expect(inTask('/tmp', '/tmpfile/a.ts')).toBe('/tmpfile/a.ts');
    expect(inTask('C:\\work\\shop', 'C:\\work\\shop\\src\\a.ts')).toBe('src/a.ts');
  });

  it('keeps what the user changed by hand: a note per file, and the list sent with a message', () => {
    const t = task();
    seq = 0;
    applyEvent(t, numbered({ type: 'user_edit', path: 'src/a.ts' }));
    applyEvent(t, numbered({ type: 'user_message', text: 'Go on', edited: ['src/a.ts'] }));
    expect(t.feed[0]).toMatchObject({ kind: 'edit', path: 'src/a.ts' });
    expect(t.feed[1]).toMatchObject({ kind: 'user', text: 'Go on', edited: ['src/a.ts'] });
  });

  it('shows what was done with git in the conversation', () => {
    const t = task();
    seq = 0;
    applyEvent(t, numbered({ type: 'git', action: 'committed', subject: 'Add a limit', short: '9f8e7d6' }));
    expect(t.feed[0]).toMatchObject({ kind: 'git', action: 'committed', subject: 'Add a limit', short: '9f8e7d6' });
  });

  it('notes a restarted agent, but not the first start', () => {
    const t = task();
    seq = 0;
    applyEvent(t, numbered({ type: 'agent_started', resumed: false }));
    expect(t.feed).toHaveLength(0);
    applyEvent(t, numbered({ type: 'agent_started', resumed: true }));
    expect(t.feed[0]).toMatchObject({ kind: 'notice', tone: 'muted' });
  });

  it('says what was handed to another agent: the task, or a chat beside its own conversation', () => {
    const handed = { type: 'agent_switched', from: 'mock', fromName: 'Practice agent', to: 'mock-2', toName: 'Second' };
    const t = task();
    seq = 0;
    applyEvent(t, numbered(handed));
    expect(t.info.agentId).toBe('mock-2');
    expect(t.feed[0]).toMatchObject({ kind: 'notice' });
    expect((t.feed[0] as { text: string }).text).toMatch(/^The task was handed from Practice agent to Second\./);
    // A chat is held in the shape of a task, and says of itself what it is.
    const chat = task();
    applyEvent(chat, numbered({ ...handed, chat: true }));
    expect((chat.feed[0] as { text: string }).text).toMatch(/^This chat was handed from Practice agent to Second\./);
  });
});
