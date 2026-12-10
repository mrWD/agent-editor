import { createSignal } from 'solid-js';

/**
 * How wide the user made the panes at the sides of a task: the files on the
 * left, the conversation on the right. Remembered between visits, and the same
 * for every task.
 */
export type Side = 'files' | 'agent';

export type SideLimits = { min: number; max: number; initial: number };

export const SIDES: Record<Side, SideLimits> = {
  files: { min: 160, max: 560, initial: 230 },
  agent: { min: 280, max: 760, initial: 380 },
};

/** The least room the code in the middle keeps, whatever the sides are dragged to. */
export const MIDDLE_MIN = 320;

/**
 * The width a side gets when it is asked to be `wanted` wide.
 *
 * It stays between its own limits, and it never takes the middle's last room:
 * `room` is how wide the three panes are together, `other` how wide the other
 * side is. In a window too narrow for all of that, the side's own least width wins.
 */
export function fitSide(side: Side, wanted: number, room = Infinity, other = 0): number {
  const { min, max, initial } = SIDES[side];
  if (!Number.isFinite(wanted)) return initial;
  const most = Math.max(min, Math.min(max, room - other - MIDDLE_MIN));
  return Math.round(Math.max(min, Math.min(most, wanted)));
}

/** Reads what was kept. Anything that is not a width is passed over. */
export function readSides(kept: string | null): Record<Side, number> {
  const found = parse(kept);
  const one = (side: Side) =>
    typeof found[side] === 'number' ? fitSide(side, found[side] as number) : SIDES[side].initial;
  return { files: one('files'), agent: one('agent') };
}

/**
 * Reads which sides were folded away. A side is open unless what was kept says,
 * in so many words, that it is not: nothing kept, or something damaged, hides nothing.
 */
export function readFolded(kept: string | null): Record<Side, boolean> {
  const folded = parse(kept).folded;
  const list = Array.isArray(folded) ? folded : [];
  return { files: list.includes('files'), agent: list.includes('agent') };
}

function parse(kept: string | null): Partial<Record<Side | 'folded', unknown>> {
  try {
    const parsed: unknown = JSON.parse(kept ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) return parsed;
  } catch {
    // Damaged: as good as nothing kept.
  }
  return {};
}

const KEY = 'ae.sides';

const stored = (() => {
  try {
    const kept = localStorage.getItem(KEY);
    return { widths: readSides(kept), folded: readFolded(kept) };
  } catch {
    return { widths: readSides(null), folded: readFolded(null) };
  }
})();

const [files, setFiles] = createSignal(stored.widths.files);
const [agent, setAgent] = createSignal(stored.widths.agent);
const [filesFolded, setFilesFolded] = createSignal(stored.folded.files);
const [agentFolded, setAgentFolded] = createSignal(stored.folded.agent);

function keep() {
  const folded = (['files', 'agent'] as const).filter((side) => !sideOpen(side));
  try {
    localStorage.setItem(KEY, JSON.stringify({ files: files(), agent: agent(), folded }));
  } catch {
    // Private windows may refuse storage; the choice still holds for this visit.
  }
}

export const sideWidth = (side: Side): number => (side === 'files' ? files() : agent());

/** Whether a side is on screen. A side that is folded away keeps its width for when it comes back. */
export const sideOpen = (side: Side): boolean => !(side === 'files' ? filesFolded() : agentFolded());

export function setSideWidth(side: Side, wanted: number, room?: number) {
  const opposite: Side = side === 'files' ? 'agent' : 'files';
  // A side that is folded away takes no room from this one.
  const other = sideOpen(opposite) ? sideWidth(opposite) : 0;
  (side === 'files' ? setFiles : setAgent)(fitSide(side, wanted, room, other));
  keep();
}

/** Folds a side away or brings it back. Remembered between visits, like the widths. */
export function setSideOpen(side: Side, open: boolean) {
  (side === 'files' ? setFilesFolded : setAgentFolded)(!open);
  keep();
}

/** The id of the button that brings a side back, so the keyboard can be handed to it. */
export const sideToggleId = (side: Side) => `side-toggle-${side}`;

/**
 * Folds a side away from inside it. The keyboard goes to the button that brings the side back:
 * left in a pane that is no longer on screen, it would be nowhere.
 */
export function foldSide(side: Side) {
  setSideOpen(side, false);
  document.getElementById(sideToggleId(side))?.focus();
}

/**
 * Which side a key press folds away or brings back, if any: ⌘B (Ctrl+B outside a Mac) the files,
 * ⌥⌘B (Ctrl+Alt+B) the conversation, as in other editors. The key is told by its place on the
 * keyboard as well as by its letter, so it works in a layout that has no Latin letters.
 * `inTerminal` says the keys are being typed into a terminal: outside a Mac, Ctrl+B there belongs
 * to the program that runs in it.
 */
export function sideOfKey(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  onMac: boolean,
  inTerminal = false,
): Side | null {
  const mod = onMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.shiftKey) return null;
  if (event.code !== 'KeyB' && event.key.toLowerCase() !== 'b') return null;
  if (event.altKey) return 'agent';
  return inTerminal && !onMac ? null : 'files';
}
