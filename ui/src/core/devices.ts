/**
 * The plain logic of the Devices bar of the Preview: what stands on the screen
 * and in which order, how it is laid out at one scale, how often each device's
 * picture is asked for, and how sets and devices are put into words.
 * Nothing here touches the screen or the core, so all of it is tested as is.
 *
 * Every frame is named by a key: `w:<width>` for a browser width, `ios:<id>` for
 * a simulator, `android:<id>` for an emulator (`android:avd:<name>`) or a device
 * on a cable (`android:<serial>`). The core keeps the order and the sets by these.
 */

import {
  BEZEL,
  deviceName,
  FRAME_HEAD,
  frameHeight,
  GAP,
  layoutFrames,
  MAX_WIDTH,
  MIN_WIDTH,
  type Device,
  type DeviceKind,
} from './preview';

export type FrameKey = string;

export const widthKey = (width: number): FrameKey => `w:${width}`;
export const deviceKey = (kind: DeviceKind, id: string): FrameKey => `${kind}:${id}`;

/** What a key names: a browser width, or a device of a kind by what the core opens it by. */
export function readKey(key: string): { width: number } | { kind: DeviceKind; id: string } | null {
  const width = /^w:(\d{3,4})$/.exec(key);
  if (width) {
    const value = Number(width[1]);
    return value >= MIN_WIDTH && value <= MAX_WIDTH ? { width: value } : null;
  }
  const device = /^(ios|android):([A-Za-z0-9._:-]+)$/.exec(key);
  return device ? { kind: device[1] as DeviceKind, id: device[2]! } : null;
}

/** A device the user put on the screen, as the task remembers it: enough to show it before the core is asked. */
export type ShownDevice = {
  /** Its frame's key: `ios:<udid>`, `android:avd:<name>`, `android:<serial>`. */
  key: FrameKey;
  kind: DeviceKind;
  /** What the core opens it by: the UDID, `avd:<name>`, the serial. */
  id: string;
  name: string;
  /** "iOS 27.0", "watchOS 12.0", "Android 15". */
  system: string;
  family: string;
  /** Whether it has a browser to open the app's address in. */
  browser: boolean;
  usb: boolean;
};

/** A listed device as the frame of it is remembered. */
export function shownOf(kind: DeviceKind, device: Device): ShownDevice {
  return {
    key: deviceKey(kind, device.key),
    kind,
    id: device.key,
    name: device.name,
    system: device.system,
    family: device.family,
    browser: device.browser,
    usb: device.usb,
  };
}

/** Reads the devices a task remembers. What is not a device is left out, and each key counts once. */
export function readShownDevices(raw: unknown): ShownDevice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.flatMap((one: unknown) => {
    const data = (one ?? {}) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    const kind = data.kind === 'ios' || data.kind === 'android' ? data.kind : null;
    const id = text(data.id);
    if (!kind || !id || readKey(deviceKey(kind, id)) === null) return [];
    const key = deviceKey(kind, id);
    if (seen.has(key)) return [];
    seen.add(key);
    return [
      {
        key,
        kind,
        id,
        name: text(data.name) || id,
        system: text(data.system),
        family: text(data.family) || (kind === 'ios' ? 'iPhone' : 'Android'),
        browser: data.browser !== false,
        usb: data.usb === true,
      } satisfies ShownDevice,
    ];
  });
}

/** How the frames of a project stand, as the core keeps it. */
export type Arrangement = {
  order: FrameKey[];
  pinned: FrameKey | null;
  hidden: FrameKey[];
  byKind: boolean;
  sets: DeviceSet[];
};

/** Widths and devices saved under a name. */
export type DeviceSet = { name: string; items: { key: FrameKey; name: string }[] };

export const noArrangement = (): Arrangement => ({ order: [], pinned: null, hidden: [], byKind: false, sets: [] });

export function readArrangement(raw: unknown): Arrangement {
  const data = (raw ?? {}) as Record<string, unknown>;
  const keys = (value: unknown) =>
    Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string' && readKey(key) !== null) : [];
  const sets = (Array.isArray(data.sets) ? data.sets : []).flatMap((one: unknown) => {
    const set = (one ?? {}) as Record<string, unknown>;
    if (typeof set.name !== 'string' || !set.name) return [];
    const items = (Array.isArray(set.items) ? set.items : []).flatMap((item: unknown) => {
      const it = (item ?? {}) as Record<string, unknown>;
      return typeof it.key === 'string' && readKey(it.key) !== null
        ? [{ key: it.key, name: typeof it.name === 'string' ? it.name : '' }]
        : [];
    });
    return items.length > 0 ? [{ name: set.name, items }] : [];
  });
  return {
    order: keys(data.order),
    pinned: typeof data.pinned === 'string' && readKey(data.pinned) !== null ? data.pinned : null,
    hidden: keys(data.hidden),
    byKind: data.byKind === true,
    sets,
  };
}

/** 0 for a width, 1 for Apple, 2 for Android: the order of "By kind". */
function kindRank(key: FrameKey): number {
  if (key.startsWith('w:')) return 0;
  return key.startsWith('ios:') ? 1 : 2;
}

/**
 * The order the frames on the screen stand in: the pinned one first, then those the arrangement
 * placed, in its order, then the rest as they came. "By kind" keeps that order within each kind.
 */
export function placed(onScreen: FrameKey[], arrangement: Arrangement): FrameKey[] {
  const here = new Set(onScreen);
  const known = arrangement.order.filter((key) => here.has(key));
  const rest = onScreen.filter((key) => !arrangement.order.includes(key));
  let order = [...known, ...rest];
  if (arrangement.byKind) order = [...order].sort((a, b) => kindRank(a) - kindRank(b));
  const pin = arrangement.pinned;
  if (pin && here.has(pin)) order = [pin, ...order.filter((key) => key !== pin)];
  return order;
}

/** The order with one frame moved to stand at `to` (counted in the order without it). */
export function moved(order: FrameKey[], key: FrameKey, to: number): FrameKey[] {
  if (!order.includes(key)) return order;
  const without = order.filter((one) => one !== key);
  const at = Math.max(0, Math.min(to, without.length));
  return [...without.slice(0, at), key, ...without.slice(at)];
}

/** The order with one frame moved a place or more forward (negative) or back. */
export function movedBy(order: FrameKey[], key: FrameKey, by: number): FrameKey[] {
  const at = order.indexOf(key);
  return at < 0 ? order : moved(order, key, at + by);
}

/**
 * How often one device's picture is asked for, in milliseconds, when this many are on view.
 * A picture takes the computer a moment, and seconds on a busy Mac: with many devices each is
 * asked less often, so that together they never keep it busy.
 */
export function pollEvery(onView: number): number {
  if (onView <= 2) return 1000;
  return Math.min(6000, 500 * onView);
}

/** How many pictures may be on their way at once, whatever the number of devices. */
export const PICTURES_AT_ONCE = 2;

/** "10 running · 1 starting · 1 off": how the devices on the screen stand. Empty when there are none. */
export function statesLine(states: ('running' | 'starting' | 'off' | 'unknown')[]): string {
  const count = (state: string) => states.filter((one) => one === state).length;
  return [
    [count('running'), 'running'],
    [count('starting'), 'starting'],
    [count('off'), 'off'],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(' · ');
}

/** "12 now: 5 widths, 5 Apple, 2 Android": what a set saved now would hold. */
export function setSummary(keys: FrameKey[]): string {
  const widths = keys.filter((key) => key.startsWith('w:')).length;
  const apple = keys.filter((key) => key.startsWith('ios:')).length;
  const android = keys.filter((key) => key.startsWith('android:')).length;
  const parts = [
    widths > 0 ? `${widths} ${widths === 1 ? 'width' : 'widths'}` : '',
    apple > 0 ? `${apple} Apple` : '',
    android > 0 ? `${android} Android` : '',
  ].filter(Boolean);
  return parts.length === 0 ? 'Nothing is on the screen' : `${keys.length} now: ${parts.join(', ')}`;
}

/** "320, 375, iPhone 16, Pixel 9": the frames of a set, as they are named. */
export function setLine(set: DeviceSet): string {
  return set.items.map((item) => (item.key.startsWith('w:') ? item.key.slice(2) : item.name || item.key)).join(', ');
}

/** Whether a set is exactly what is on the screen. */
export function setIsShown(set: DeviceSet, onScreen: FrameKey[]): boolean {
  const keys = set.items.map((item) => item.key);
  return keys.length === onScreen.length && keys.every((key) => onScreen.includes(key));
}

/** What a browser width is called in a frame's head: "Phone 320". */
export function widthName(width: number): string {
  return `${deviceName(width)} ${width}`;
}

/** The devices of a list grouped under the system they run, in the order the core listed them. */
export function bySystem(devices: Device[]): { system: string; devices: Device[] }[] {
  const groups: { system: string; devices: Device[] }[] = [];
  for (const device of devices) {
    const system = device.system || 'Other';
    const group = groups.find((one) => one.system === system);
    if (group) group.devices.push(device);
    else groups.push({ system, devices: [device] });
  }
  // The newest system first, as Xcode lists them.
  const version = (text: string) => (/(\d+)(?:\.(\d+))?/.exec(text) ?? []).slice(1).map((n) => Number(n ?? 0));
  const family = (text: string) => text.split(' ')[0]!;
  return groups.sort((a, b) => {
    if (family(a.system) !== family(b.system)) {
      // iOS before watchOS, tvOS and visionOS.
      const rank = (text: string) => ['iOS', 'watchOS', 'tvOS', 'visionOS'].indexOf(family(text));
      return rank(a.system) - rank(b.system);
    }
    const [x, y] = [version(a.system), version(b.system)];
    return (y[0] ?? 0) - (x[0] ?? 0) || (y[1] ?? 0) - (x[1] ?? 0);
  });
}

// ---------- laying the frames out ----------

/** How the frames are fitted to the stage. */
export type Fit = 'all' | 'row' | 'one';

/** Room a frame keeps above its picture for its name, the line under it and a note, on screen. */
export const HEAD = FRAME_HEAD;
/** The size a device is laid out at before its first picture says better: a phone, standing. */
export const PLACEHOLDER = { width: 390, height: 844 };

/** One frame to be laid out: its size at full scale, without its head. `null` height: a page, which takes any height. */
export type Box = { key: FrameKey; width: number; height: number | null };

export type Laid = {
  /** How much smaller than life everything is drawn. */
  scale: number;
  /** How tall a page is shown, in its own pixels. */
  pageHeight: number;
};

/** The narrowest a frame stands on the screen, whatever its scale: its name and its "⋯" need the room. */
export const FRAME_MIN = 160;

/** How wide a frame stands on the screen at a scale. */
export function frameWidth(width: number, scale: number): number {
  return Math.max(FRAME_MIN, Math.floor((width + 2 * BEZEL) * scale));
}

/** The narrowest scale "All on screen" goes to; below it nothing can be read or tapped. */
const SMALLEST = 0.08;
/** Pages are never laid out shorter than this, in their own pixels. */
const SHORTEST_PAGE = 480;

/** The rows the boxes fall into at a scale, left to right as they stand. */
function rowsAt(boxes: Box[], scale: number, room: number): Box[][] {
  const rows: Box[][] = [];
  let row: Box[] = [];
  let used = 0;
  for (const box of boxes) {
    const width = frameWidth(box.width, scale);
    if (row.length > 0 && used + GAP + width > room) {
      rows.push(row);
      row = [];
      used = 0;
    }
    used += (row.length > 0 ? GAP : 0) + width;
    row.push(box);
  }
  if (row.length > 0) rows.push(row);
  return rows;
}

/**
 * Lays the frames out on a stage of `room` pixels. "All on screen" finds the largest scale at which
 * every frame fits, in rows that break where the next would not fit, so sizes compare truly. "One
 * row" keeps them side by side at the scale the tallest fits the height at, to scroll sideways. "One
 * at a time" fits the first box alone. Pages take the height of the tallest device beside them;
 * without one they fill the stage, as the Preview always did.
 */
export function layoutAll(boxes: Box[], room: { width: number; height: number }, fit: Fit): Laid {
  if (boxes.length === 0 || room.width <= 0) return { scale: 1, pageHeight: SHORTEST_PAGE };
  const devices = boxes.filter((box) => box.height !== null).map((box) => box.height!);
  // A page is never shorter than can be read, however small the screens beside it.
  const tallest = devices.length > 0 ? Math.max(SHORTEST_PAGE, ...devices) : null;
  const usable = Math.max(1, room.height);
  /** A page that fills the height at a scale, made smaller when it would be shorter than can be read. */
  const filling = (scale: number): Laid => {
    const page = Math.floor((usable - HEAD) / scale) - 2 * BEZEL;
    if (page >= SHORTEST_PAGE) return { scale, pageHeight: page };
    return {
      scale: Math.max(0.05, Math.min(scale, (usable - HEAD) / (SHORTEST_PAGE + 2 * BEZEL))),
      pageHeight: SHORTEST_PAGE,
    };
  };
  if (fit === 'one') {
    const box = boxes[0]!;
    const byWidth = room.width / (box.width + 2 * BEZEL);
    if (box.height === null) return filling(Math.min(1, byWidth));
    const scale = Math.min(1, byWidth, (usable - HEAD) / (box.height + 2 * BEZEL));
    return { scale: Math.max(0.05, scale), pageHeight: tallest ?? SHORTEST_PAGE };
  }
  if (fit === 'row') {
    if (tallest === null) {
      // Pages alone: readable, filling the height, scrolling sideways when they do not fit.
      const widths = boxes.map((box) => box.width + 2 * BEZEL).reduce((a, b) => a + b, 0);
      return filling(Math.min(1, Math.max(0.33, (room.width - GAP * (boxes.length - 1)) / widths)));
    }
    const scale = Math.min(1, (usable - HEAD) / (tallest + 2 * BEZEL));
    return { scale: Math.max(0.05, scale), pageHeight: tallest };
  }
  // All on screen.
  const pageHeight = (scale: number, rows: number) =>
    tallest ??
    Math.max(SHORTEST_PAGE, Math.floor((usable - GAP * (rows - 1)) / rows / scale - HEAD / scale) - 2 * BEZEL);
  const fits = (scale: number) => {
    const rows = rowsAt(boxes, scale, room.width);
    const page = pageHeight(scale, Math.min(rows.length, 2));
    const height = rows
      .map((row) => HEAD + Math.max(...row.map((box) => ((box.height ?? page) + 2 * BEZEL) * scale)))
      .reduce((a, b) => a + b, 0);
    return height + GAP * (rows.length - 1) <= usable;
  };
  if (tallest === null) {
    // Pages alone stand as they always did: one row as large as fits the width, more rows at a third.
    const laid = layoutFrames(
      boxes.map((box) => box.width),
      room.width,
    );
    return { scale: laid.scale, pageHeight: frameHeight(room.height, laid.rows.length, laid.scale) };
  }
  let [low, high] = [SMALLEST, 1];
  if (fits(high)) return { scale: 1, pageHeight: pageHeight(1, 1) };
  for (let step = 0; step < 18; step++) {
    const middle = (low + high) / 2;
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return { scale: low, pageHeight: pageHeight(low, rowsAt(boxes, low, room.width).length) };
}

/** The size a device's frame is laid out at, in its own points: what its last picture said, else a standing phone. */
export function deviceBox(key: FrameKey, points: [number, number] | null): Box {
  const [width, height] = points ?? [PLACEHOLDER.width, PLACEHOLDER.height];
  return { key, width, height };
}
