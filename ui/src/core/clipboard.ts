import { core } from './client';
import { shellMark, type ShellMark } from './shell';

/**
 * The system's clipboard, for "Copy" and "Paste" in a menu.
 *
 * Writing is what any page may do while the user presses something. Reading
 * is another matter: the web view of the desktop app (WKWebView on a Mac)
 * answers a script that reads the clipboard with a "Paste" bubble the user
 * has to press, each time, or with a refusal. So inside the app the text is
 * read by the app itself, through the core, and a menu's "Paste" pastes at
 * once. In a browser there is only the browser's own way, which asks the user
 * the first time or every time; when it says no, the user is told to use the
 * keyboard, which always works.
 */

type Request = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
/** The part of `navigator.clipboard` used here. */
type WebClipboard = { readText?: () => Promise<string>; writeText?: (text: string) => Promise<void> };

const webClipboard = (): WebClipboard | undefined =>
  typeof navigator === 'undefined' ? undefined : (navigator.clipboard as WebClipboard | undefined);

/** Whether "Paste" can be offered here at all: always in the app, in a browser when it lets a page ask. */
export function canPaste(
  mark: ShellMark | null = shellMark(),
  web: WebClipboard | undefined = webClipboard(),
): boolean {
  return mark !== null || typeof web?.readText === 'function';
}

/**
 * The text on the clipboard; empty when it holds none. Fails, with words for
 * the user, when the clipboard may not be read.
 */
export async function readClipboard(
  mark: ShellMark | null = shellMark(),
  request: Request = (method, params) => core.request(method, params),
  web: WebClipboard | undefined = webClipboard(),
): Promise<string> {
  if (mark) {
    const answer = await request<{ text: string | null }>('clipboard.read', { key: mark.key });
    return typeof answer?.text === 'string' ? answer.text : '';
  }
  if (typeof web?.readText !== 'function') {
    throw new Error('This browser does not let a page read the clipboard. Paste with the keyboard.');
  }
  try {
    return await web.readText();
  } catch {
    throw new Error('The browser did not let the clipboard be read. Paste with the keyboard.');
  }
}

/** Copies through a text box that is on the page for a moment: the way that works where the clipboard cannot be written to directly. */
function copyThroughBox(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.setAttribute('aria-hidden', 'true');
  box.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.append(box);
  box.select();
  const copied = (() => {
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    }
  })();
  box.remove();
  before?.focus();
  return copied;
}

/**
 * Puts a text on the clipboard. Must be called while the user's press is
 * being handled: a browser lets a page write to the clipboard only then.
 */
export async function copyText(
  text: string,
  web: WebClipboard | undefined = webClipboard(),
  through: (text: string) => boolean = copyThroughBox,
): Promise<void> {
  if (typeof web?.writeText === 'function') {
    try {
      await web.writeText(text);
      return;
    } catch {
      // Refused: a page that is not served safely, or a browser that wants another way.
    }
  }
  if (!through(text)) throw new Error('Could not copy. Select the text and copy it with the keyboard.');
}
