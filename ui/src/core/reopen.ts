/**
 * Where the window of the app was left, so that it opens there again.
 *
 * In a browser the address after "#" is the place, and it survives a reload.
 * The app's window always opens on the bare address of the core, which is
 * Home; so the last place is kept here, and the app's window goes back to it.
 */

const KEY = 'ae.lastPlace';

/** Notes the place the window shows now. */
export function rememberPlace(hash: string, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage) {
  if (!hash.startsWith('#/')) return;
  try {
    storage?.setItem(KEY, hash);
  } catch {
    // Storage may be refused; the window then opens on Home, as it always did.
  }
}

/** The place noted last, if any. */
export function rememberedPlace(
  storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage,
): string | null {
  try {
    return storage?.getItem(KEY) ?? null;
  } catch {
    return null;
  }
}

/**
 * Where to take a window that has just opened: the place it was left, unless its address names a
 * place of its own (a link, a reload) or the place is gone (the task was archived meanwhile).
 */
export function placeToReopen(
  hash: string,
  remembered: string | null,
  taskExists: (id: string) => boolean,
): string | null {
  if (hash !== '' && hash !== '#') return null;
  if (!remembered?.startsWith('#/') || remembered === '#/') return null;
  const task = /^#\/task\/([^/]+)/.exec(remembered);
  if (task && !taskExists(task[1]!)) return null;
  return remembered;
}
