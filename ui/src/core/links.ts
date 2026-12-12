/**
 * Files named in what an agent says: which text is a file, and where a link to one leads.
 * Nothing here needs a page, so all of it is tested by itself.
 */

/** Endings that make a bare name, with no folder in front, read as a file. */
const KNOWN =
  'md|txt|json|jsonc|toml|yaml|yml|lock|ts|tsx|js|jsx|mjs|cjs|css|scss|html|vue|svelte|rs|go|py|rb|java|kt|swift|c|h|cpp|cs|php|sh|sql|xml|env|ini|conf|gradle';
const FILE = new RegExp(
  String.raw`^(?:\./)?((?:[\w@.-]+/)+[\w@.-]*\w|[\w@-][\w@.-]*\.(?:${KNOWN}))(?::(\d+))?(?::\d+)?$`,
);

/** A file an agent named in its answer: the path from the task's folder and, if given, the line. */
export function fileIn(text: string): { path: string; line?: number } | null {
  const found = FILE.exec(text.trim());
  if (!found) return null;
  return { path: found[1], line: found[2] ? Number(found[2]) : undefined };
}

/**
 * The file a link leads to, when the agent linked a file and not a page: by its full path or from
 * the task's folder, with the line as `:12`, `:12:3` or `#L12`. Agents write such links in their
 * own ways (`/Users/me/app/main.py:10`, `file:///…`, `src/a.ts#L3-L9`, `C:\app\main.py`).
 * `null` for a link out of the app and for one to a place on the page.
 */
export function fileOfLink(href: string): { path: string; line?: number } | null {
  let where = href.trim();
  try {
    where = decodeURI(where);
  } catch {
    // Not a well-formed address: take it as it is written.
  }
  const local = /^file:\/\/(?:localhost)?\/?(.*)$/i.exec(where);
  if (local) where = /^[a-z]:[\\/]/i.test(local[1]) ? local[1] : `/${local[1]}`;
  // "/C:/app/main.py" is the same file as "C:/app/main.py".
  else if (/^\/[a-z]:[\\/]/i.test(where)) where = where.slice(1);
  const onDrive = /^[a-z]:[\\/]/i.test(where);

  let line: number | undefined;
  const anchor = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(where);
  const colon = /:(\d+)(?::\d+)?$/.exec(where);
  if (anchor) {
    line = Number(anchor[1]);
    where = where.slice(0, anchor.index);
  } else if (colon) {
    const before = where.slice(0, colon.index);
    // "tel:123" and "localhost:3000" are addresses; a file with a line has a folder or an ending.
    if (!/[\\/.]/.test(before)) return null;
    line = Number(colon[1]);
    where = before;
  }
  if (where === '' || where.startsWith('#') || where.startsWith('?')) return null;
  if (!onDrive && /^[a-z][a-z0-9+.-]*:/i.test(where)) return null;
  return { path: where.replace(/^\.\//, ''), line };
}

/** The file a link made by `fileLink` leads to. */
export function fileAt(link: Element): { path: string; line?: number } | null {
  const path = link.getAttribute('data-file');
  if (!path) return null;
  const line = Number(link.getAttribute('data-line'));
  return { path, line: line > 0 ? line : undefined };
}
