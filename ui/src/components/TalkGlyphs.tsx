import type { JSX } from 'solid-js';

/**
 * The small marks on the line of the conversation: what kind of step a row is. Each is drawn in
 * the colour of the text around it and says nothing to a screen reader: the row's words do.
 */
function Mark(props: { children: JSX.Element; size?: number; width?: number }): JSX.Element {
  return (
    <svg
      width={props.size ?? 12}
      height={props.size ?? 12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width={props.width ?? 1.6}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {props.children}
    </svg>
  );
}

export const Glyph = {
  /** The plan of a turn: a list. */
  Plan: () => (
    <Mark>
      <path d="M6 4h7M6 8h7M6 12h7M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
    </Mark>
  ),
  /** A file was changed. */
  Edit: () => (
    <Mark>
      <path d="M10.5 2.5l3 3L6 13H3v-3z" />
    </Mark>
  ),
  /** A command was run. */
  Run: () => (
    <Mark>
      <path d="M3 4.5L6.5 8 3 11.5M8.5 12h4.5" />
    </Mark>
  ),
  /** Something was looked for. */
  Search: () => (
    <Mark>
      <circle cx="7" cy="7" r="4" />
      <path d="M10 10l3.5 3.5" />
    </Mark>
  ),
  /** A file or a page was read. */
  Read: () => (
    <Mark>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M9 2.5v3h3" />
    </Mark>
  ),
  /** The work of a whole turn: how long it took. */
  Worked: () => (
    <Mark>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </Mark>
  ),
  /** A commit, a push, a merge request. */
  Git: () => (
    <Mark>
      <circle cx="8" cy="8" r="2.5" />
      <path d="M1.5 8h4M10.5 8h4" />
    </Mark>
  ),
  /** What the agent thought on the way. */
  Thought: () => (
    <Mark width={2.2}>
      <path d="M4 8h.01M8 8h.01M12 8h.01" />
    </Mark>
  ),
  /** A note one agent of a team left for the next. */
  Note: () => (
    <Mark>
      <path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" />
    </Mark>
  ),
  /** The code was put back to an earlier point. */
  Rewind: () => (
    <Mark>
      <path d="M3 8a5 5 0 1 0 1.5-3.5" />
      <path d="M3 2.5V5h2.5" />
    </Mark>
  ),
  /** The agent asks before it does something. */
  Ask: () => (
    <Mark width={1.8}>
      <path d="M6 6a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2v.5M8 12h.01" />
    </Mark>
  ),
  /** Pressed, it opens. */
  Closed: () => (
    <Mark>
      <path d="M6 4l4 4-4 4" />
    </Mark>
  ),
  /** Pressed, it closes. */
  Open: () => (
    <Mark>
      <path d="M4 6l4 4 4-4" />
    </Mark>
  ),
  /** More of what the conversation offers. */
  More: () => (
    <Mark size={16} width={2.2}>
      <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />
    </Mark>
  ),
};
