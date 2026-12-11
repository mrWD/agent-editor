import { describe, expect, it } from 'vitest';
import { agentForNewChat, chatAgents, frontOf, readFront, stateWord } from './chats';
import type { AgentDef } from './store';

const agent = (id: string, more: Partial<AgentDef> = {}): AgentDef => ({
  id,
  name: id,
  short: id.slice(0, 2),
  vendor: 'Test',
  available: true,
  note: null,
  spendsTokens: false,
  ...more,
});

describe('several chats in one task', () => {
  it('gives a new chat the agent of its task when that agent can have a chat', () => {
    const agents = [agent('mock'), agent('claude', { isDefault: true }), agent('codex')];
    expect(agentForNewChat('codex', agents)).toBe('codex');
  });

  it('gives it the agent new tasks start with when the task has none of its own to give', () => {
    const agents = [
      agent('mock'),
      agent('claude', { isDefault: true }),
      agent('shell', { speaks: 'terminal' }),
      agent('gone', { available: false }),
    ];
    // A task that is worked on by hand has no agent; one in a terminal, or one that is not installed, cannot chat.
    expect(agentForNewChat('hand', agents)).toBe('claude');
    expect(agentForNewChat('shell', agents)).toBe('claude');
    expect(agentForNewChat('gone', agents)).toBe('claude');
    // Without an agent picked for new tasks it is the first that can.
    expect(agentForNewChat('hand', [agent('shell', { speaks: 'terminal' }), agent('mock'), agent('codex')])).toBe(
      'mock',
    );
    expect(agentForNewChat('hand', [agent('shell', { speaks: 'terminal' })])).toBeNull();
  });

  it('offers a chat the installed agents the editor talks to directly', () => {
    const agents = [agent('mock'), agent('shell', { speaks: 'terminal' }), agent('gone', { available: false })];
    expect(chatAgents(agents).map((one) => one.id)).toEqual(['mock']);
  });

  it('says the state of a chat in a word or two', () => {
    expect(stateWord('running', true)).toBe('working');
    expect(stateWord('waiting_permission', true)).toBe('asks you');
    expect(stateWord('idle', true)).toBe('your turn');
    expect(stateWord('asleep', true)).toBe('asleep');
    // A chat nothing was said in has no agent either, but it does not sleep: it has not begun.
    expect(stateWord('asleep', false)).toBe('new');
  });

  it('puts the main chat in front where the kept chat is gone', () => {
    const kept = { t1: 'c2', t2: 'c9' };
    expect(frontOf(kept, 't1', ['c1', 'c2'])).toBe('c2');
    expect(frontOf(kept, 't2', ['c1'])).toBeNull();
    expect(frontOf(kept, 't3', ['c1'])).toBeNull();
  });

  it('reads what was kept in the browser, and nothing from what is not that', () => {
    expect(readFront('{"t1":"c2"}')).toEqual({ t1: 'c2' });
    expect(readFront('{"t1":"c2","t2":7,"t3":null}')).toEqual({ t1: 'c2' });
    for (const broken of [null, '', 'not json', '[1,2]', '"text"', 'null']) expect(readFront(broken)).toEqual({});
  });
});
