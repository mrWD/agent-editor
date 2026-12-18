import { describe, expect, it } from 'vitest';
import {
  bySystem,
  deviceBox,
  layoutAll,
  moved,
  movedBy,
  noArrangement,
  placed,
  pollEvery,
  readArrangement,
  readKey,
  readShownDevices,
  setIsShown,
  setLine,
  setSummary,
  statesLine,
  type Box,
} from './devices';
import { FRAME_HEAD, type Device } from './preview';

describe('the keys of frames', () => {
  it('name a width, a simulator, an emulator or a device on a cable', () => {
    expect(readKey('w:320')).toEqual({ width: 320 });
    expect(readKey('ios:3E7E567C-C688')).toEqual({ kind: 'ios', id: '3E7E567C-C688' });
    expect(readKey('android:avd:Pixel_9')).toEqual({ kind: 'android', id: 'avd:Pixel_9' });
    for (const bad of ['w:20', 'w:9000', 'mac:1', 'ios:', 'android:a b', '']) expect(readKey(bad)).toBeNull();
  });

  it('are read back from what a task remembers, each once', () => {
    const read = readShownDevices([
      { kind: 'ios', id: 'AAAA', name: 'iPhone 16', system: 'iOS 18.6', family: 'iPhone', browser: true },
      { kind: 'ios', id: 'AAAA', name: 'Again' },
      { kind: 'android', id: 'avd:Pixel_9', name: 'Pixel 9' },
      { kind: 'watch', id: 'X' },
      'nonsense',
    ]);
    expect(read.map((one) => [one.key, one.name, one.browser])).toEqual([
      ['ios:AAAA', 'iPhone 16', true],
      ['android:avd:Pixel_9', 'Pixel 9', true],
    ]);
    expect(readShownDevices(null)).toEqual([]);
  });
});

describe('the order on the screen', () => {
  const onScreen = ['w:320', 'w:768', 'ios:AAAA', 'android:avd:Pixel_9'];

  it('is as placed, with what was never placed after, and the pinned one first', () => {
    const arrangement = { ...noArrangement(), order: ['ios:AAAA', 'w:768', 'ios:GONE'] };
    expect(placed(onScreen, arrangement)).toEqual(['ios:AAAA', 'w:768', 'w:320', 'android:avd:Pixel_9']);
    expect(placed(onScreen, { ...arrangement, pinned: 'android:avd:Pixel_9' })).toEqual([
      'android:avd:Pixel_9',
      'ios:AAAA',
      'w:768',
      'w:320',
    ]);
    // A pin of a frame that is not on the screen changes nothing.
    expect(placed(onScreen, { ...arrangement, pinned: 'ios:GONE' })[0]).toBe('ios:AAAA');
  });

  it('by kind puts widths, then Apple, then Android, each in its own order', () => {
    const arrangement = {
      ...noArrangement(),
      order: ['android:avd:Pixel_9', 'w:768', 'ios:AAAA', 'w:320'],
      byKind: true,
    };
    expect(placed(onScreen, arrangement)).toEqual(['w:768', 'w:320', 'ios:AAAA', 'android:avd:Pixel_9']);
  });

  it('moves a frame to a place, or a place at a time with the arrow keys', () => {
    expect(moved(onScreen, 'ios:AAAA', 0)).toEqual(['ios:AAAA', 'w:320', 'w:768', 'android:avd:Pixel_9']);
    expect(moved(onScreen, 'w:320', 99)).toEqual(['w:768', 'ios:AAAA', 'android:avd:Pixel_9', 'w:320']);
    expect(movedBy(onScreen, 'w:768', 1)).toEqual(['w:320', 'ios:AAAA', 'w:768', 'android:avd:Pixel_9']);
    expect(movedBy(onScreen, 'w:320', -1)).toEqual(onScreen);
    expect(moved(onScreen, 'ios:GONE', 0)).toEqual(onScreen);
  });

  it('is read from what the core keeps, without what is not a frame', () => {
    const read = readArrangement({
      order: ['w:320', 7, 'bad'],
      pinned: 'ios:AAAA',
      hidden: ['w:1600'],
      byKind: true,
      sets: [
        { name: 'Small', items: [{ key: 'w:320', name: 'Phone 320' }, { key: 'x' }] },
        { name: 'Empty', items: [] },
      ],
    });
    expect(read).toEqual({
      order: ['w:320'],
      pinned: 'ios:AAAA',
      hidden: ['w:1600'],
      byKind: true,
      sets: [{ name: 'Small', items: [{ key: 'w:320', name: 'Phone 320' }] }],
    });
    expect(readArrangement(undefined)).toEqual(noArrangement());
  });
});

describe('pictures of many devices', () => {
  it('are asked for less often the more there are on view', () => {
    expect(pollEvery(1)).toBe(1000);
    expect(pollEvery(2)).toBe(1000);
    expect(pollEvery(6)).toBe(3000);
    expect(pollEvery(40)).toBe(6000);
  });
});

describe('words of the Devices bar', () => {
  it('say how the devices stand and what a set would hold', () => {
    expect(statesLine(['running', 'running', 'starting', 'off', 'unknown'])).toBe('2 running · 1 starting · 1 off');
    expect(statesLine([])).toBe('');
    expect(setSummary(['w:320', 'w:768', 'ios:A', 'ios:B', 'android:avd:P'])).toBe(
      '5 now: 2 widths, 2 Apple, 1 Android',
    );
    expect(setSummary(['w:320'])).toBe('1 now: 1 width');
    expect(setSummary([])).toBe('Nothing is on the screen');
    const set = {
      name: 'Small',
      items: [
        { key: 'w:320', name: '' },
        { key: 'ios:A', name: 'iPhone 16' },
      ],
    };
    expect(setLine(set)).toBe('320, iPhone 16');
    expect(setIsShown(set, ['ios:A', 'w:320'])).toBe(true);
    expect(setIsShown(set, ['ios:A'])).toBe(false);
  });

  it('group the simulators under their system, the newest first, iOS before the watch', () => {
    const device = (name: string, system: string): Device => ({
      id: name,
      key: name,
      name,
      system,
      state: 'off',
      family: 'iPhone',
      browser: true,
      usb: false,
      note: null,
    });
    const groups = bySystem([
      device('Watch', 'watchOS 12.0'),
      device('Old', 'iOS 18.6'),
      device('New', 'iOS 27.0'),
      device('Newer', 'iOS 27.2'),
    ]);
    expect(groups.map((group) => [group.system, group.devices.map((one) => one.name)])).toEqual([
      ['iOS 27.2', ['Newer']],
      ['iOS 27.0', ['New']],
      ['iOS 18.6', ['Old']],
      ['watchOS 12.0', ['Watch']],
    ]);
  });
});

describe('laying frames out at one scale', () => {
  const page = (width: number): Box => ({ key: `w:${width}`, width, height: null });
  const room = { width: 1200, height: 700 };

  it('fits every frame on the screen, devices and pages alike, at one scale', () => {
    const boxes = [page(320), page(768), page(1600), deviceBox('ios:A', [402, 874]), deviceBox('ios:B', [1032, 1376])];
    const laid = layoutAll(boxes, room, 'all');
    expect(laid.scale).toBeGreaterThan(0.1);
    expect(laid.scale).toBeLessThan(0.5);
    // Pages are as tall as the tallest device beside them, so their sizes compare.
    expect(laid.pageHeight).toBe(1376);
    // A little larger would not fit.
    expect(layoutAll(boxes, { ...room, height: room.height * 1.5 }, 'all').scale).toBeGreaterThan(laid.scale);
  });

  it('keeps pages alone as they always stood', () => {
    const laid = layoutAll([page(320), page(768)], room, 'all');
    expect(laid.scale).toBe(1);
    expect(laid.pageHeight).toBeGreaterThanOrEqual(480);
  });

  it('in one row scales to the height of the tallest device, and one at a time to the stage', () => {
    const boxes = [page(320), deviceBox('ios:A', [402, 874])];
    const row = layoutAll(boxes, room, 'row');
    expect(row.scale).toBeCloseTo((700 - FRAME_HEAD) / (874 + 20), 5);
    const one = layoutAll([deviceBox('ios:A', [402, 874])], room, 'one');
    expect(one.scale).toBeCloseTo(row.scale, 5);
    const wide = layoutAll([page(1600)], room, 'one');
    expect(wide.scale).toBeCloseTo(1200 / 1620, 5);
    // A page alone on a low stage is not cut off: it is made smaller, never shorter than can be read.
    const low = layoutAll([page(320)], { width: 1200, height: 400 }, 'one');
    expect(low.pageHeight).toBe(480);
    expect((low.pageHeight + 20) * low.scale + FRAME_HEAD).toBeLessThanOrEqual(400.5);
  });

  it('lays a device out as a standing phone until its first picture says its size', () => {
    expect(deviceBox('ios:A', null)).toEqual({ key: 'ios:A', width: 390, height: 844 });
  });
});
