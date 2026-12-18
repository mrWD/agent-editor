/**
 * The emails of a project in the Preview: the types the core answers in, the
 * page a frame is given, and the words for what is said about a message.
 */

/** A template as the core lists it. */
export type EmailTemplate = {
  path: string;
  /** "mjml" for a file that has to be made into HTML first. */
  kind: 'html' | 'mjml';
  /** What the task did to it, when it touched it. */
  change: 'added' | 'modified' | null;
};

export type EmailList = {
  templates: EmailTemplate[];
  /** How many were left out of a very long list. */
  more: number;
  note: string | null;
};

/** An element of a message a note is about, as the template has it. */
export type EmailSpot = {
  /** The line of the template it is written on, from 1. `null` when the core could not tell it for sure. */
  line: number | null;
  /** That line of the template; without a line, the element as the message has it. */
  text: string;
};

/** Something a mail client is known to do to a message. */
export type EmailNote = {
  kind: string;
  text: string;
  danger: boolean;
  /** The elements it is about. Empty for what is said of the message as a whole. */
  spots: EmailSpot[];
};

/** Something of a message the user can give a value for. */
export type EmailAsk = {
  /** The name a template has for it; the value is kept under it. */
  key: string;
  /** A place for a value, a condition, a part that is repeated, or an empty block of a layout. */
  kind: 'text' | 'yes' | 'times' | 'block';
  /** The mark as the template has it. */
  written: string;
  value: string | null;
};

/** A message with the values of the user put in. */
export type EmailFilled = {
  html: string;
  asks: EmailAsk[];
  /** The layout the template is put into, when it names one that was found. */
  layout: string | null;
  /** What was not understood. It is not in the page. */
  left: string[];
  part: boolean;
};

/** One template, read to be shown. */
export type Email = {
  path: string;
  kind: 'html' | 'mjml';
  /** The page. `null` when the template could not be made into one. */
  html: string | null;
  /** What stands in place of the page then. */
  needs: string | null;
  /** How the page was made: "as it is written", "by the project's mjml". */
  made: string;
  /** How much the HTML of the message weighs. */
  bytes: number;
  notes: EmailNote[];
  /** The places that are filled in when the message is sent, as they are written. */
  places: string[];
  /** Whether it is a part of a message that a layout is put around. */
  part: boolean;
  /** The same message with values put in. `null` for a template that fills nothing in. */
  filled: EmailFilled | null;
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');

export function readEmailList(raw: unknown): EmailList {
  const data = (raw ?? {}) as Record<string, unknown>;
  const templates = (Array.isArray(data.templates) ? data.templates : []).flatMap((one: unknown) => {
    const template = (one ?? {}) as Record<string, unknown>;
    const path = text(template.path);
    if (!path) return [];
    const change = template.change === 'added' || template.change === 'modified' ? template.change : null;
    return [{ path, kind: template.kind === 'mjml' ? 'mjml' : 'html', change } satisfies EmailTemplate];
  });
  const more = typeof data.more === 'number' && data.more > 0 ? Math.floor(data.more) : 0;
  return { templates, more, note: text(data.note) || null };
}

const ASK_KINDS = ['text', 'yes', 'times', 'block'] as const;
const strings = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter((one): one is string => typeof one === 'string');

function readFilled(raw: unknown): EmailFilled | null {
  const data = (raw ?? {}) as Record<string, unknown>;
  if (typeof data.html !== 'string') return null;
  const asks = (Array.isArray(data.asks) ? data.asks : []).flatMap((one: unknown) => {
    const ask = (one ?? {}) as Record<string, unknown>;
    const key = text(ask.key);
    if (!key) return [];
    const kind = ASK_KINDS.find((known) => known === ask.kind) ?? 'text';
    const value = typeof ask.value === 'string' ? ask.value : null;
    return [{ key, kind, written: text(ask.written) || key, value } satisfies EmailAsk];
  });
  return {
    html: data.html,
    asks,
    layout: text(data.layout) || null,
    left: strings(data.left),
    part: data.part === true,
  };
}

export function readEmail(raw: unknown): Email {
  const data = (raw ?? {}) as Record<string, unknown>;
  const notes = (Array.isArray(data.notes) ? data.notes : []).flatMap((one: unknown): EmailNote[] => {
    const note = (one ?? {}) as Record<string, unknown>;
    if (!text(note.text)) return [];
    const spots = (Array.isArray(note.spots) ? note.spots : []).flatMap((at: unknown): EmailSpot[] => {
      const spot = (at ?? {}) as Record<string, unknown>;
      const line = typeof spot.line === 'number' && Number.isInteger(spot.line) && spot.line > 0 ? spot.line : null;
      return text(spot.text) || line !== null ? [{ line, text: text(spot.text) }] : [];
    });
    return [{ kind: text(note.kind), text: text(note.text), danger: note.danger === true, spots }];
  });
  const html = typeof data.html === 'string' ? data.html : null;
  return {
    path: text(data.path),
    kind: data.kind === 'mjml' ? 'mjml' : 'html',
    html,
    needs: text(data.needs) || (html === null ? 'This template could not be shown.' : null),
    made: text(data.made) || 'as it is written',
    bytes: typeof data.bytes === 'number' && data.bytes > 0 ? data.bytes : 0,
    notes,
    places: strings(data.places),
    part: data.part === true,
    filled: html === null ? null : readFilled(data.filled),
  };
}

/** How a message is shown: with the values put in, or as its template is written. */
export type EmailHow = 'filled' | 'written';

/** The page that is on show. A template that fills nothing in is the same either way. */
export function emailShown(email: Email, how: EmailHow): { html: string | null; part: boolean; filled: boolean } {
  if (how === 'filled' && email.filled) return { html: email.filled.html, part: email.filled.part, filled: true };
  return { html: email.html, part: email.part, filled: false };
}

/** "5 places, 2 with a value": how much of a message the user has filled in. */
export function givenWords(asks: EmailAsk[]): string {
  const given = asks.filter((ask) => ask.value !== null).length;
  const places = `${asks.length} ${asks.length === 1 ? 'place' : 'places'}`;
  return given === 0 ? `${places}, none with a value` : `${places}, ${given} with a value`;
}

/** Whether a condition holds as the user has it. One nothing was said about does. */
export function askHolds(ask: EmailAsk): boolean {
  if (ask.value === null) return true;
  return !['', 'no', 'false', '0', 'off', 'none'].includes(ask.value.trim().toLowerCase());
}

/** How many times a part that is repeated is shown: once, unless the user said otherwise. */
export function askTimes(ask: EmailAsk): number {
  const times = Number.parseInt(ask.value ?? '', 10);
  return Number.isFinite(times) && times >= 0 ? Math.min(times, 20) : 1;
}

/** The widths a message is looked at: a phone, the column mail is written for, and a wide window. */
export const EMAIL_WIDTHS: { width: number; name: string }[] = [
  { width: 320, name: 'Phone' },
  { width: 600, name: 'Mail column' },
  { width: 800, name: 'Wide window' },
];

/** The smallest a frame is drawn: below it, the row scrolls instead. */
export const SMALLEST_SCALE = 0.35;

/**
 * How far the frames are drawn down so that all of them stand side by side in `room` pixels, with
 * `gap` between two: one scale for all, so their widths still compare. Never larger than they are.
 */
export function framesScale(widths: number[], room: number, gap: number): number {
  const frames = widths.reduce((sum, width) => sum + width, 0);
  const free = room - gap * Math.max(0, widths.length - 1);
  if (frames <= 0 || !Number.isFinite(room) || free <= 0) return 1;
  return Math.min(1, Math.max(SMALLEST_SCALE, Math.floor((free / frames) * 100) / 100));
}

/** The file of a template without its folders, and the folders without the file. */
export function emailName(path: string): string {
  return path.split('/').pop() || path;
}

export function emailFolder(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

/** The template that is on show: the one that was picked while it is still listed, otherwise the first. */
export function emailOnShow(list: EmailList | null, picked: string | null): string | null {
  const templates = list?.templates ?? [];
  return templates.find((one) => one.path === picked)?.path ?? templates[0]?.path ?? null;
}

/** "3 KB": the weight of a message, rounded up as mail clients count it. */
export function weightWords(bytes: number): string {
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

const SCHEME_QUERY = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/gi;
/** A question of a style sheet that is always answered yes, and one that never is. */
const ALWAYS = '(min-width: 0px)';
const NEVER = '(max-width: 0px)';

/** Whether a `color-scheme` leaves the choice to the reader's system: it names both light and dark. */
const choosesScheme = (value: string) => /\blight\b/i.test(value) && /\bdark\b/i.test(value);

/**
 * The page as a reader whose system is light, or dark, gets it. A browser does
 * not pass a theme on to a page inside a frame in every engine, and nothing
 * runs in these frames that could ask, so the text of the page is changed to
 * the same effect: what its styles ask about the system's theme is answered
 * for the theme on show, and a `color-scheme` that leaves the choice to the
 * system is told which. A message that says nothing of the dark is left as it
 * is, and so looks the same in both.
 */
export function emailInTheme(html: string, theme: 'light' | 'dark'): string {
  return (
    html
      .replace(SCHEME_QUERY, (_, scheme: string) => (scheme.toLowerCase() === theme ? ALWAYS : NEVER))
      // In a style sheet or a style attribute.
      .replace(
        /(color-scheme\s*:\s*)([a-z\s]+?)(\s*(?:!\s*important)?\s*(?:[;}"']|$))/gi,
        (whole, before, value, after) => (choosesScheme(value) ? `${before}${theme}${after}` : whole),
      )
      // In the head: <meta name="color-scheme" content="light dark">, whichever of the two comes first.
      .replace(/<meta\b[^>]*>/gi, (tag) =>
        /\bname\s*=\s*["']?(?:supported-)?color-schemes?\b/i.test(tag)
          ? tag.replace(/(\bcontent\s*=\s*)(["'])([^"']*)\2/i, (whole, before, quote, value) =>
              choosesScheme(value) ? `${before}${quote}${theme}${quote}` : whole,
            )
          : tag,
      )
  );
}

/**
 * The page a frame is given, for a theme. Two things are put into it, right
 * after the place a page says such things: a link never opens inside the
 * frame, and, with pictures held back, no picture is fetched or drawn, as in a
 * mail client that holds them back until the reader says otherwise. They go
 * after the doctype, never before it: a page that begins with anything else is
 * drawn the old way.
 */
export function emailPage(html: string, pictures: boolean, theme: 'light' | 'dark' = 'light'): string {
  const page = emailInTheme(html, theme);
  const added =
    '<base target="_blank">' +
    (pictures ? '' : '<meta http-equiv="Content-Security-Policy" content="img-src \'none\'">');
  for (const after of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const found = after.exec(page);
    if (found) {
      const at = found.index + found[0].length;
      return page.slice(0, at) + added + page.slice(at);
    }
  }
  return added + page;
}

/** How high a frame stands for a page of that height: never a sliver, and never taller than a long scroll. */
export function frameHeightFor(pageHeight: number): number {
  if (!Number.isFinite(pageHeight) || pageHeight <= 0) return 480;
  return Math.min(4000, Math.max(160, Math.ceil(pageHeight)));
}

/** How many of the notes deserve a second look. */
export function emailDangers(email: Email): number {
  return email.notes.filter((note) => note.danger).length;
}

/** The note whose places in the template are on show: the one picked while it is still said, else the first with any. */
export function noteOnShow(email: Email, picked: string | null): EmailNote | null {
  const placed = email.notes.filter((note) => note.spots.length > 0);
  return placed.find((note) => note.kind === picked) ?? placed[0] ?? null;
}

/** " (in the template at lines 4, 9)": where a note is in the template, for the agent. Empty when no line is known. */
export function linesWords(note: EmailNote): string {
  const lines = [...new Set(note.spots.flatMap((spot) => (spot.line === null ? [] : [spot.line])))];
  if (lines.length === 0) return '';
  return ` (in the template at ${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')})`;
}

/** What is said about a message as text for the agent. */
export function emailForAgent(email: Email): { title: string; text: string } {
  const lines = [
    `About the email template ${email.path}, read from the file. Nothing was sent, and no mail client was asked.`,
  ];
  if (email.html === null) lines.push('', `It could not be shown: ${email.needs ?? 'no page came of it.'}`);
  else lines.push('', `It is shown ${email.made} and weighs ${weightWords(email.bytes)}.`);
  if (email.part) lines.push('It is a part of a message: the layout that is put around it was not looked at.');
  if (email.notes.length > 0) {
    lines.push('', 'What mail clients are known to do to it:');
    for (const note of email.notes)
      lines.push(`- ${note.danger ? 'Look twice: ' : ''}${note.text.replaceAll('`', '')}${linesWords(note)}`);
  } else if (email.html !== null) {
    lines.push('', 'By rule, nothing was found that mail clients are known to break.');
  }
  if (email.places.length > 0) {
    lines.push('', `Filled in when it is sent, and shown as written: ${email.places.join(', ')}`);
  }
  return { title: `the email ${email.path}`, text: lines.join('\n') };
}
