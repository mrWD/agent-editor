import type { Extension } from '@codemirror/state';
import { layer, RectangleMarker } from '@codemirror/view';

/**
 * A thin line down the editor after so many characters, to see at a glance
 * when a line of code gets longer than that. It only shows: nothing is
 * wrapped, cut or refused because of it.
 *
 * It is drawn behind the text, as the selection is, and stands where the
 * character after the last allowed one begins. Where the editor is narrower
 * than that, lines are wrapped before they reach it and there is no line.
 */
export function ruler(column: number | null): Extension {
  if (column === null) return [];
  return layer({
    above: false,
    class: 'cm-rulerLayer',
    // The layer is measured anew whenever the text is drawn anew or the editor changes its size.
    update: (update) => update.geometryChanged,
    markers(view) {
      const scroller = view.scrollDOM.getBoundingClientRect();
      const content = view.contentDOM.getBoundingClientRect();
      const line = view.contentDOM.querySelector('.cm-line');
      const before = line ? Number.parseFloat(getComputedStyle(line).paddingLeft) || 0 : 0;
      // Counted from where the scrolled text begins, as everything in a layer is.
      const start = content.left - scroller.left + view.scrollDOM.scrollLeft;
      const left = Math.round(start + before + column * view.defaultCharacterWidth);
      // Past the right edge of the text it would only make the editor scroll sideways.
      if (left >= start + content.width - 1) return [];
      const height = Math.max(view.contentHeight, view.scrollDOM.clientHeight);
      return [new RectangleMarker('cm-ruler', left, 0, null, height)];
    },
  });
}
