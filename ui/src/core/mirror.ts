/**
 * The Mirror of the Preview, as the interface sees it: one browser frame leads,
 * and what is done in it (a click, typing into a field, a box ticked, a choice
 * made, a form sent, another page of the app) is done in every frame that
 * follows. The page's script tells what was done and finds the same element in
 * the other frames (see "the mirror" in the core's `preview_page.js`); this
 * reads what it tells and puts it into words. Nothing here touches the screen.
 *
 * A simulator or an emulator takes part too. The app's page on it carries the
 * same script, which talks through the core instead of between windows. An app
 * of its own on it has no page: a tap on its picture is described by the device
 * (`idb`, `uiautomator`) and found on the others by the id the app gave the
 * element. Pages follow pages and apps follow apps.
 */

/** What the page's script says an element is, so another frame can find the same one. */
export type MirrorTarget = {
  id: string;
  testid: string;
  label: string;
  role: string;
  name: string;
  tag: string;
  field: string;
  /** The name of the part of the page it stands in: "Password policy". */
  context: string;
  /** Which way it was found by, and which of those that fit it was. */
  by: string;
  index: number;
};

/** One thing done in the frame that leads. */
export type MirrorAction =
  | { kind: 'click' | 'submit'; target: MirrorTarget }
  | { kind: 'input' | 'choose'; target: MirrorTarget; value: string }
  | { kind: 'check'; target: MirrorTarget; checked: boolean }
  | { kind: 'route'; path: string };

const text = (value: unknown, most = 200) => (typeof value === 'string' ? value.slice(0, most) : '');

function readTarget(raw: unknown): MirrorTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const target = {
    id: text(data.id),
    testid: text(data.testid),
    label: text(data.label),
    role: text(data.role, 40),
    name: text(data.name),
    tag: text(data.tag, 40),
    field: text(data.field),
    context: text(data.context),
    by: text(data.by, 20),
    index: typeof data.index === 'number' && Number.isInteger(data.index) && data.index >= 0 ? data.index : 0,
  };
  // An element with nothing to be found by cannot be repeated anywhere.
  return target.id || target.testid || target.label || (target.role && target.name) || target.field ? target : null;
}

/** Reads what a page told of an action. `null` when it is not one. */
export function readAction(raw: unknown): MirrorAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  if (data.kind === 'route') {
    const path = text(data.path, 2000);
    return path.startsWith('/') ? { kind: 'route', path } : null;
  }
  const target = readTarget(data.target);
  if (!target) return null;
  switch (data.kind) {
    case 'click':
    case 'submit':
      return { kind: data.kind, target };
    case 'input':
    case 'choose':
      return { kind: data.kind, target, value: text(data.value, 2000) };
    case 'check':
      return { kind: 'check', target, checked: data.checked === true };
    default:
      return null;
  }
}

/** What an element is called in a sentence: its name, its label, else what kind of thing it is. */
function called(target: MirrorTarget): string {
  return target.name || target.label || target.field || target.testid || target.id || `a ${target.tag}`;
}

/**
 * "Clicked Edit on Password policy", "Typed in Minimum length", "Ticked A digit": an action in
 * words. What was typed is not said: it may be a password.
 */
export function actionWords(action: MirrorAction): string {
  if (action.kind === 'route') return `Went to ${action.path}`;
  const what = called(action.target);
  const where = action.target.context && action.target.context !== what ? ` on ${action.target.context}` : '';
  switch (action.kind) {
    case 'click':
      return `Clicked ${what}${where}`;
    case 'submit':
      return `Sent ${what === `a ${action.target.tag}` ? 'a form' : what}${where}`;
    case 'input':
      return `Typed in ${what}${where}`;
    case 'choose':
      return `Chose in ${what}${where}`;
    case 'check':
      return `${action.checked ? 'Ticked' : 'Unticked'} ${what}${where}`;
  }
}

/** How one frame that follows did with an action: done, could not ("no such button"), or no answer yet. */
export type Answer = { ok: true } | { ok: false; why: string };

/** One action of the frame that leads, and how the frames that follow did with it. */
export type MirrorStep = {
  seq: number;
  /** When it was done, in milliseconds. */
  at: number;
  words: string;
  /** The frames that were asked to repeat it, by key. */
  asked: string[];
  answers: Record<string, Answer>;
  /** The frames whose time to answer is over: one that has not answered by then did not. */
  late: string[];
};

/** How long a frame that follows has to answer before it is said not to have. */
export const ANSWER_WITHIN_MS = 2500;
/** A device waits a while for the element, and its tools are slower than a frame next door. */
export const DEVICE_ANSWER_WITHIN_MS = 20_000;

/** "repeated on 7 of 9", and what each frame that could not said: "Wide 1600: no such button". */
export function stepLine(step: MirrorStep, nameOf: (key: string) => string): { repeated: string; problems: string[] } {
  const done = step.asked.filter((key) => step.answers[key]?.ok === true).length;
  const problems = step.asked.flatMap((key) => {
    const answer = step.answers[key];
    if (answer && !answer.ok) return [`${nameOf(key)}: ${answer.why}`];
    if (!answer && step.late.includes(key)) return [`${nameOf(key)}: did not answer`];
    return [];
  });
  const repeated = step.asked.length === 0 ? 'no frame follows' : `repeated on ${done} of ${step.asked.length}`;
  return { repeated, problems };
}

/** "Phone 320 leads · 7 follow · Wide 1600 does not": how the frames stand in the Mirror, for the line under them. */
export function standingLine(lead: string | null, follow: string[], not: string[]): string {
  if (!lead) return 'Pick a frame to lead';
  const parts = [`${lead} leads`, `${follow.length} ${follow.length === 1 ? 'follows' : 'follow'}`];
  if (not.length === 1) parts.push(`${not[0]} does not`);
  else if (not.length > 1) parts.push(`${not.length} do not`);
  return parts.join(' · ');
}

/** How many steps are kept to look back at. */
export const HISTORY = 20;

/** An element of an app of its own, as the device it was tapped on described it. */
export type NativeTarget = {
  /** The id the app gave it for tests: accessibilityIdentifier, testID, a Semantics identifier. */
  id: string;
  /** What it says to a screen reader, or its text. */
  label: string;
  kind: 'button' | 'field' | 'switch' | 'element';
};

/** One thing done in an app of its own on the device that leads: a tap on an element, or text set in a field. */
export type NativeAction =
  { kind: 'tap'; target: NativeTarget | null } | { kind: 'text'; target: NativeTarget | null; text: string };

/** Reads what the core said was under a tap. `null` when there is nothing to find it by. */
export function readNativeTarget(raw: unknown): NativeTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const kind = data.kind === 'button' || data.kind === 'field' || data.kind === 'switch' ? data.kind : 'element';
  const target = { id: text(data.id, 300), label: text(data.label, 300), kind } as const;
  return target.id || target.label ? target : null;
}

/** "Tapped Pay now", "Set text in Email": an action in an app, in words. What was typed is not said. */
export function nativeWords(action: NativeAction): string {
  const what = action.target ? action.target.label || action.target.id : null;
  if (action.kind === 'tap') return what ? `Tapped ${what}` : 'Tapped a place with nothing to find it by';
  return what ? `Set text in ${what}` : 'Typed text';
}

/**
 * How a device takes part in the Mirror: through the app's page on it, through an app of its own,
 * or not at all, with the reason in a sentence.
 */
export type MirrorWay = { by: 'page' } | { by: 'app' } | { by: 'none'; why: string };

/** What tapping in an app on a simulator needs when this Mac does not have it. */
export const APP_NEEDS_IDB =
  'Repeating in an app on a simulator needs idb on this Mac: brew install facebook/fb/idb-companion, then pipx install fb-idb.';

/** How a device can take part, from what it is and what it shows. */
export function mirrorWay(device: {
  family: string;
  browser: boolean;
  kind: 'ios' | 'android';
  /** What the frame shows: the app's address, or a build. */
  shows: 'address' | 'build';
  /** The build is installed and shown on it. */
  app: boolean;
  /** Its picture can be tapped from here: on a simulator, idb is there. */
  touch: boolean;
}): MirrorWay {
  if (device.family === 'Apple Watch') {
    return {
      by: 'none',
      why: 'A watch has no Safari, and idb does not reach a watch: the Mirror leaves it out.',
    };
  }
  if (device.shows === 'build') {
    if (!device.app) return { by: 'none', why: 'Install and show the build first: then it can follow and lead.' };
    if (device.kind === 'ios' && !device.touch) return { by: 'none', why: APP_NEEDS_IDB };
    return { by: 'app' };
  }
  if (!device.browser) return { by: 'none', why: 'It shows its own screen: there is no app on it to repeat in.' };
  return { by: 'page' };
}
