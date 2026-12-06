import { describe, expect, it } from 'vitest';
import { kindOf } from './AgentChoices';

describe('what kind of thing an agent offers to set', () => {
  it('is what the agent says it is', () => {
    expect(kindOf({ id: 'a', name: 'Default (recommended)', category: 'model' })).toBe('model');
    expect(kindOf({ id: 'b', name: 'Default', category: 'thought_level' })).toBe('thought');
    expect(kindOf({ id: 'c', name: 'Default', category: 'mode' })).toBe('mode');
  });

  it('is told by what the setting is called when the agent leaves the kind out', () => {
    expect(kindOf({ id: 'model', name: 'Model' })).toBe('model');
    expect(kindOf({ id: 'reasoning_effort', name: 'Effort', category: null })).toBe('thought');
    expect(kindOf({ id: 'permission', name: 'Ask first' })).toBe('mode');
    // A model is a model even when its name has "mode" in it; what is none of these is "other".
    expect(kindOf({ id: 'fast', name: 'Fast answers' })).toBe('other');
  });
});
