import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';

/**
 * What a right click offers wherever it lands, on top of what the place
 * itself offers: the selected text, a link, a block of code. It is what keeps
 * "Copy" within reach now that the system's own menu is not shown.
 */

/** What can be read off the place that was clicked, without knowing which part of the interface it is. */
export type Clicked = {
  /** The text that is selected, when the click was on it or inside what holds it. */
  selected: string;
  /** A link out of the app, such as a pull request or an issue in its tracker. */
  link: { href: string; open: () => void } | null;
  /** A block of code in a text an agent or a tracker wrote. */
  code: string | null;
};

/** The items for what was clicked. Pure, so it can be checked without a page. */
export function generalItems(clicked: Clicked, copy: (text: string) => unknown = copyText): MenuItem[] {
  const items: MenuItem[] = [];
  if (clicked.link) {
    const { href, open } = clicked.link;
    items.push({ group: 'open', label: 'Open the link in the browser', run: open });
    items.push({ group: 'clipboard', label: 'Copy the link', run: () => copy(href) });
  }
  if (clicked.selected !== '') {
    const text = clicked.selected;
    items.push({ group: 'clipboard', label: 'Copy', keys: 'Mod+C', run: () => copy(text) });
  }
  if (clicked.code !== null) {
    const code = clicked.code;
    items.push({ group: 'clipboard', label: 'Copy the code block', run: () => copy(code) });
  }
  return items;
}

/** True for an address that leaves the app: a web page or a mail address. */
export const leavesApp = (href: string): boolean => /^(https?:|mailto:)/i.test(href);

/**
 * True when a click on `el` is about the selected `range`: the click was on it, or in the text
 * it is part of. A click somewhere else on the screen is not about a selection made elsewhere.
 */
export function clickIsOn(range: Range, el: Element): boolean {
  const holder =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  return range.intersectsNode(el) || holder?.contains(el) === true;
}

/** Reads what was clicked off the page. */
export function clickedAt(target: EventTarget | null): Clicked {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const nothing: Clicked = { selected: '', link: null, code: null };
  if (!el) return nothing;

  const selection = window.getSelection();
  let selected = '';
  if (selection && !selection.isCollapsed && selection.rangeCount > 0 && clickIsOn(selection.getRangeAt(0), el)) {
    selected = selection.toString();
  }

  // The address as it is written: a link inside the app is written from "#", and is not one to "open in the browser".
  const href = el.closest('a[href]')?.getAttribute('href') ?? '';
  const link = leavesApp(href) ? { href, open: () => window.open(href, '_blank', 'noopener,noreferrer') } : null;

  const block = el.closest('.md pre');
  const code = block ? (block.textContent ?? '').replace(/\n$/, '') : null;

  return { selected: selected.trim() === '' ? '' : selected, link, code };
}
