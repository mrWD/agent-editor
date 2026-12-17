import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

/**
 * The editor in the colours of the design: graphite ground, four syntax
 * colours, the accent for the caret. Every colour that depends on the ground
 * is a name from the style sheet, so the light theme changes the editor with
 * everything else. Sizes come from the mockup of the
 * workbench: 13px mono, line height 1.7, a 34px column for author badges.
 */
const frame = EditorView.theme(
  {
    '&': {
      height: '100%',
      color: 'var(--text)',
      backgroundColor: 'transparent',
      fontSize: '13px',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: 'var(--mono)',
      lineHeight: '1.7',
      overflowX: 'hidden',
    },
    '.cm-content': { padding: '10px 0', caretColor: 'var(--accent)' },
    '.cm-line': { padding: '0 16px 0 6px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
    // The selection is drawn behind the text, and so behind the ground of every line: no line may have
    // a ground that lets nothing through. It is quieter while the editor does not have the keyboard.
    '.cm-selectionBackground': { backgroundColor: 'var(--selection-idle)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'var(--selection)',
    },
    // The lines that show how deep code is: one for every step a line is indented by, drawn on the ground of
    // the line itself, from where its text begins. A step is so many letters wide, and so is the pattern.
    '.cm-guided': {
      backgroundImage:
        'repeating-linear-gradient(to right, var(--line) 0, var(--line) 1px, transparent 1px, transparent calc(var(--guide-step) * 1ch))',
      backgroundSize: 'calc(var(--guides) * var(--guide-step) * 1ch) 100%',
      backgroundRepeat: 'no-repeat',
      backgroundOrigin: 'content-box',
    },
    // Names the language's own grammar does not tell apart, marked by the editor (see `pythonNames`).
    '.cm-name-type': { color: 'var(--syn-type)' },
    '.cm-name-given': { color: 'var(--syn-given)' },
    // The line that shows where a line of code gets too long: seen when looked for, and not in the way of reading.
    '.cm-ruler': { width: '0', borderLeft: '1px solid var(--line-strong)', pointerEvents: 'none' },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      color: 'var(--text-3)',
      border: 'none',
      paddingLeft: '8px',
    },
    '.cm-marks': { width: '34px' },
    '.cm-marks .cm-gutterElement': { display: 'flex', alignItems: 'center' },
    '.cm-lineNumbers .cm-gutterElement': { minWidth: '22px', padding: '0', textAlign: 'right' },
    '.cm-foldGutter': { width: '18px' },
    '.cm-foldGutter .cm-gutterElement': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '0',
      cursor: 'pointer',
    },
    '.cm-fold-mark': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '14px',
      height: '14px',
      borderRadius: '3px',
      color: 'var(--text-3)',
    },
    '.cm-fold-mark svg': {
      width: '10px',
      height: '10px',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.5',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    },
    '.cm-fold-mark:hover': { backgroundColor: 'var(--veil-3)', color: 'var(--text)' },
    '.cm-fold-mark-closed': { color: 'var(--accent)' },
    // The marks of tests: a button on the line each test starts on.
    '.cm-tests': { width: '18px' },
    '.cm-tests .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0' },
    '.cm-test-mark': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '16px',
      height: '16px',
      padding: '0',
      border: '0',
      borderRadius: '4px',
      backgroundColor: 'transparent',
      color: 'var(--text-2)',
      cursor: 'pointer',
    },
    '.cm-test-mark:hover': { backgroundColor: 'var(--veil-3)' },
    '.cm-test-mark svg': {
      width: '14px',
      height: '14px',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.4',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    },
    '.cm-test-none': { color: 'var(--green)' },
    '.cm-test-passed': { color: 'var(--green)' },
    '.cm-test-failed': { color: 'var(--red)' },
    '.cm-test-running': { color: 'var(--accent)' },
    '.cm-test-running svg': { animation: 'test-turn 0.9s linear infinite' },
    '@media (prefers-reduced-motion: reduce)': { '.cm-test-running svg': { animation: 'none' } },
    // A verdict from before the last change: its ring is broken.
    '.cm-test-stale circle': { strokeDasharray: '2.4 2' },
    '.cm-foldPlaceholder': {
      margin: '0 6px',
      padding: '1px 8px',
      border: '1px solid var(--line-strong)',
      borderRadius: '4px',
      backgroundColor: 'var(--pressed)',
      color: 'var(--text-2)',
      fontFamily: 'var(--sans)',
      fontSize: '11.5px',
      cursor: 'pointer',
    },
    '.cm-foldPlaceholder:hover': { color: 'var(--text)' },
    // The first lines of the blocks around the top of the screen, pinned above the code. The frame stays at
    // the top of the scrolled text and takes no room in it: it has no size of its own, and the rows in it are
    // given the width of the editor as it is measured.
    '.cm-pinned': {
      position: 'sticky',
      top: '0',
      left: '0',
      zIndex: '300',
      flex: 'none',
      width: '0',
      height: '0',
    },
    // A thin line and a shadow under the rows say that they lie over the code, and are not the code under them.
    '.cm-pinned-rows': {
      position: 'absolute',
      top: '0',
      left: '0',
      overflow: 'hidden',
      backgroundColor: 'var(--ground)',
      boxShadow: '0 1px 0 var(--line-strong), 0 8px 12px -8px rgba(0, 0, 0, 0.55)',
    },
    // One row is one line high whatever its line holds: a long line is cut, never wrapped.
    '.cm-pinned-line': {
      position: 'absolute',
      left: '0',
      right: '0',
      overflow: 'hidden',
      backgroundColor: 'var(--ground)',
      cursor: 'pointer',
    },
    '.cm-pinned-line:hover': { backgroundImage: 'linear-gradient(var(--veil-2), var(--veil-2))' },
    '.cm-pinned-number': { position: 'absolute', top: '0', textAlign: 'right', color: 'var(--text-3)' },
    '.cm-pinned-code': {
      display: 'block',
      padding: '0 16px 0 6px',
      overflow: 'hidden',
      whiteSpace: 'pre',
      textOverflow: 'ellipsis',
    },
    // The ground of a line is one band with the columns left of it: a ground that began where the
    // code begins left a strip in front of every line that read as a space.
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--veil-1)' },
    '.cm-activeLineGutter': { color: 'var(--text)' },
    '.cm-line-agent, .cm-gutter-agent': { backgroundColor: 'var(--agent-tint)' },
    '.cm-line-you, .cm-gutter-you': { backgroundColor: 'var(--you-tint)' },
    '.cm-badge': {
      display: 'inline-block',
      borderRadius: '4px',
      fontSize: '10px',
      lineHeight: '16px',
      textAlign: 'center',
    },
    '.cm-badge-agent': { width: '22px', backgroundColor: 'var(--agent-soft)', color: 'var(--agent-color)' },
    '.cm-badge-you': { width: '30px', backgroundColor: 'var(--text)', color: 'var(--ground)' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
      backgroundColor: 'var(--veil-4)',
      outline: 'none',
    },
    '.cm-selectionMatch': { backgroundColor: 'var(--veil-3)' },
    '.cm-searchMatch': { backgroundColor: 'rgba(245, 181, 68, 0.25)', borderRadius: '2px' },
    '.cm-searchMatch-selected': { backgroundColor: 'rgba(245, 181, 68, 0.5)' },

    // The find bar and other panels.
    '.cm-panels': { backgroundColor: 'var(--ground-deep)', color: 'var(--text)', borderColor: 'var(--line-soft)' },
    '.cm-panels-bottom': { borderTop: '1px solid var(--line-soft)' },
    '.cm-panel.cm-search': { padding: '8px 12px', fontFamily: 'var(--sans)', fontSize: '13px' },
    '.cm-panel.cm-search label': { color: 'var(--text-2)', fontSize: '12px' },
    '.cm-textfield': {
      height: '28px',
      padding: '0 8px',
      border: '1px solid var(--line)',
      borderRadius: '6px',
      backgroundColor: 'var(--ground)',
      color: 'var(--text)',
      fontFamily: 'var(--mono)',
      fontSize: '12.5px',
    },
    '.cm-textfield:focus': { outline: '2px solid var(--accent)', outlineOffset: '-1px' },
    '.cm-button': {
      height: '28px',
      padding: '0 10px',
      border: '1px solid var(--line-strong)',
      borderRadius: '6px',
      backgroundImage: 'none',
      backgroundColor: 'var(--raised)',
      color: 'var(--text)',
      fontFamily: 'var(--sans)',
      fontSize: '13px',
      cursor: 'pointer',
    },
    '.cm-panel.cm-search [name=close]': { color: 'var(--text-2)', fontSize: '18px', cursor: 'pointer' },

    // Completions and other popups.
    '.cm-tooltip': {
      border: '1px solid var(--line-strong)',
      borderRadius: '8px',
      backgroundColor: 'var(--raised)',
      color: 'var(--text)',
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.45)',
      overflow: 'hidden',
    },
    // What a completion is about is drawn beside the list, outside its frame: the list must not cut it off.
    '.cm-tooltip.cm-tooltip-autocomplete': { overflow: 'visible' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul': {
      borderRadius: '8px',
      fontFamily: 'var(--mono)',
      fontSize: '12.5px',
      maxHeight: '260px',
    },
    '.cm-tooltip.cm-completionInfo': { margin: '0 4px', padding: '0' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '4px 10px', lineHeight: '1.5' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--pressed)', color: 'var(--text)' },
    '.cm-completionDetail': { color: 'var(--text-3)', fontStyle: 'normal' },
    // What a snippet is, as its writer said it, above its code.
    '.cm-abbreviation-about': {
      margin: '0',
      padding: '8px 10px 0',
      maxWidth: '360px',
      color: 'var(--text-2)',
      fontSize: '12.5px',
      lineHeight: '1.4',
    },
    // What an abbreviation becomes, whole, beside the list: code, with its lines as they will stand.
    '.cm-abbreviation-whole': {
      margin: '0',
      padding: '8px 10px',
      maxHeight: '260px',
      overflow: 'hidden',
      fontFamily: 'var(--mono)',
      fontSize: '12px',
      lineHeight: '1.5',
      whiteSpace: 'pre',
    },
    '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--accent)' },
    '.cm-placeholder': { color: 'var(--text-3)' },
  },
  { dark: true },
);

/** The colours of code. Exported for code that is shown outside the text of a file, such as in a note over it. */
export const syntax = HighlightStyle.define([
  {
    tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword],
    color: 'var(--syn-keyword)',
  },
  { tag: [t.bool, t.null, t.self, t.atom], color: 'var(--syn-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: 'var(--syn-string)' },
  { tag: [t.number, t.unit, t.color], color: 'var(--syn-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  // Names are told apart by what they name: what is called, what kind of thing a value is, and the name a
  // value is given under (a key of an object, a field). A plain variable keeps the colour of the text.
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: 'var(--syn-function)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--syn-type)' },
  { tag: [t.definition(t.propertyName), t.labelName], color: 'var(--syn-given)' },
  { tag: [t.tagName, t.angleBracket], color: 'var(--syn-keyword)' },
  { tag: t.attributeName, color: 'var(--syn-number)' },
  { tag: [t.heading, t.strong], fontWeight: '600' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: [t.link, t.url], color: 'var(--syn-string)', textDecoration: 'underline' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--syn-meta)' },
  { tag: t.invalid, color: 'var(--syn-invalid)' },
]);

export const graphite: Extension = [frame, syntaxHighlighting(syntax)];
