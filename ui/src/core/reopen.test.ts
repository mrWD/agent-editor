import { describe, expect, it } from 'vitest';
import { placeToReopen, rememberedPlace, rememberPlace } from './reopen';

describe('the place the window opens on', () => {
  const exists = (id: string) => id === 't1';

  it('is where it was left when the window opens on the bare address', () => {
    expect(placeToReopen('', '#/task/t1/code', exists)).toBe('#/task/t1/code');
    expect(placeToReopen('#', '#/task/t1/changes', exists)).toBe('#/task/t1/changes');
    expect(placeToReopen('', '#/issues', exists)).toBe('#/issues');
  });

  it('is left alone when the address names a place, nothing was noted, or the task is gone', () => {
    expect(placeToReopen('#/', '#/task/t1/code', exists)).toBeNull();
    expect(placeToReopen('#/task/t1/plan', '#/task/t1/code', exists)).toBeNull();
    expect(placeToReopen('', null, exists)).toBeNull();
    expect(placeToReopen('', '#/', exists)).toBeNull();
    expect(placeToReopen('', 'javascript:alert(1)', exists)).toBeNull();
    expect(placeToReopen('', '#/task/archived/code', exists)).toBeNull();
  });

  it('is noted only when it is a place', () => {
    const kept = new Map<string, string>();
    const storage = {
      setItem: (key: string, value: string) => void kept.set(key, value),
      getItem: (key: string) => kept.get(key) ?? null,
    };
    rememberPlace('', storage);
    expect(rememberedPlace(storage)).toBeNull();
    rememberPlace('#/task/t1/code', storage);
    expect(rememberedPlace(storage)).toBe('#/task/t1/code');
    const refusing = {
      setItem: () => {
        throw new Error('refused');
      },
      getItem: () => {
        throw new Error('refused');
      },
    };
    rememberPlace('#/issues', refusing);
    expect(rememberedPlace(refusing)).toBeNull();
  });
});
