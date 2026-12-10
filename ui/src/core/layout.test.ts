import { describe, expect, it } from 'vitest';
import { fitSide, MIDDLE_MIN, readFolded, readSides, sideOfKey, SIDES } from './layout';

describe('how wide a side pane may be', () => {
  it('stays between its own limits', () => {
    expect(fitSide('files', 10)).toBe(SIDES.files.min);
    expect(fitSide('files', 5000)).toBe(SIDES.files.max);
    expect(fitSide('agent', 412.6)).toBe(413);
  });

  it('leaves the middle its room', () => {
    // 1200 wide, the conversation takes 380: the files may have what is left after the middle.
    expect(fitSide('files', 560, 1200, 380)).toBe(1200 - 380 - MIDDLE_MIN);
    expect(fitSide('agent', 760, 1200, 230)).toBe(1200 - 230 - MIDDLE_MIN);
  });

  it('keeps its least width in a window too narrow for everything', () => {
    expect(fitSide('files', 300, 700, 380)).toBe(SIDES.files.min);
  });

  it('falls back to the first width when asked for something that is not a number', () => {
    expect(fitSide('files', Number.NaN)).toBe(SIDES.files.initial);
  });
});

describe('what was kept between visits', () => {
  it('is read back', () => {
    expect(readSides('{"files":300,"agent":500}')).toEqual({ files: 300, agent: 500 });
  });

  it('starts as new when nothing or something damaged was kept', () => {
    const fresh = { files: SIDES.files.initial, agent: SIDES.agent.initial };
    expect(readSides(null)).toEqual(fresh);
    expect(readSides('not json')).toEqual(fresh);
    expect(readSides('[1,2]')).toEqual(fresh);
    expect(readSides('{"files":"wide"}')).toEqual(fresh);
  });

  it('brings a kept width back inside the limits', () => {
    expect(readSides('{"files":9999,"agent":1}')).toEqual({ files: SIDES.files.max, agent: SIDES.agent.min });
  });
});

describe('which sides were folded away', () => {
  it('is read back, next to the widths', () => {
    const kept = '{"files":300,"agent":500,"folded":["agent"]}';
    expect(readFolded(kept)).toEqual({ files: false, agent: true });
    expect(readSides(kept)).toEqual({ files: 300, agent: 500 });
  });

  it('hides nothing when nothing, something older or something damaged was kept', () => {
    const open = { files: false, agent: false };
    expect(readFolded(null)).toEqual(open);
    expect(readFolded('{"files":300,"agent":500}')).toEqual(open);
    expect(readFolded('not json')).toEqual(open);
    expect(readFolded('{"folded":"files"}')).toEqual(open);
    expect(readFolded('{"folded":["middle"]}')).toEqual(open);
  });
});

describe('the keys that fold a side away and bring it back', () => {
  const press = (keys: Partial<KeyboardEvent>) => ({
    key: 'b',
    code: 'KeyB',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...keys,
  });

  it('are ⌘B for the files and ⌥⌘B for the conversation on a Mac', () => {
    expect(sideOfKey(press({ metaKey: true }), true)).toBe('files');
    // With ⌥ held a Mac reports another letter for the key; its place on the keyboard still says B.
    expect(sideOfKey(press({ metaKey: true, altKey: true, key: '∫' }), true)).toBe('agent');
    expect(sideOfKey(press({ ctrlKey: true }), true)).toBeNull();
  });

  it('are Ctrl+B and Ctrl+Alt+B everywhere else', () => {
    expect(sideOfKey(press({ ctrlKey: true }), false)).toBe('files');
    expect(sideOfKey(press({ ctrlKey: true, altKey: true }), false)).toBe('agent');
    expect(sideOfKey(press({ metaKey: true }), false)).toBeNull();
  });

  it('work in a layout without Latin letters, and in one that has B somewhere else', () => {
    expect(sideOfKey(press({ metaKey: true, key: 'и' }), true)).toBe('files');
    expect(sideOfKey(press({ metaKey: true, code: 'KeyN' }), true)).toBe('files');
  });

  it('leave every other key alone', () => {
    expect(sideOfKey(press({}), true)).toBeNull();
    expect(sideOfKey(press({ metaKey: true, shiftKey: true }), true)).toBeNull();
    expect(sideOfKey(press({ metaKey: true, key: 'k', code: 'KeyK' }), true)).toBeNull();
  });

  it('leave Ctrl+B to the program in a terminal, while ⌘B on a Mac is still ours there', () => {
    expect(sideOfKey(press({ ctrlKey: true }), false, true)).toBeNull();
    expect(sideOfKey(press({ ctrlKey: true, altKey: true }), false, true)).toBe('agent');
    expect(sideOfKey(press({ metaKey: true }), true, true)).toBe('files');
  });
});
