/**
 * The text of a snippet as people write it, read into the form the editor
 * takes.
 *
 * A snippet is written the way VS Code and TextMate write one: `$1` and
 * `${1:name}` are gaps that Tab walks in the order of their numbers, `$0` is
 * where the caret ends up, `${1|one,two|}` is a gap with a choice (the first
 * is written), and `$TM_FILENAME` or `${CURRENT_YEAR}` is a word the editor
 * fills in. The same form is used for the snippets written in Settings and
 * for the files of snippets a project brings with it, so a file written for
 * VS Code is read as it is.
 *
 * The editor's own form knows numbered gaps with a word in them and nothing
 * else. What does not fit is brought as near as it goes: a gap inside the
 * word of another becomes a gap next to it, and a word with braces in it
 * stands before its gap instead of in it.
 */

/** What is known of the file a snippet is taken in, for the words the editor fills in. */
export type Around = {
  /** The path of the file inside the project, with forward slashes. */
  path: string;
  /** The moment the snippet is offered. */
  now: Date;
  /** What a line of comment starts with in the language of the file, when the language has one. */
  lineComment?: string;
  /** What opens and closes a block of comment there. */
  blockComment?: { open: string; close: string };
};

type Part =
  | { kind: 'text'; text: string }
  /** A gap, with what it is filled with at first. A number that comes a second time shows the same word. */
  | { kind: 'gap'; number: number; inside: Part[] | null }
  /** A word the editor fills in, with what stands there when it has nothing, and how it is rewritten. */
  | { kind: 'word'; name: string; inside: Part[] | null; rewrite: Rewrite | null };

type Rewrite = { find: string; put: string; flags: string };

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const two = (value: number) => String(value).padStart(2, '0');

/**
 * The words the editor fills in. Each answers with its text, or with `null` when it has none here
 * (then what the snippet gives in its place is written, as with a word nobody knows).
 */
const WORDS: Record<string, (around: Around) => string | null> = {
  TM_FILENAME: ({ path }) => path.slice(path.lastIndexOf('/') + 1),
  TM_FILENAME_BASE: ({ path }) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(0, dot) : name;
  },
  RELATIVE_FILEPATH: ({ path }) => path,
  // Nothing is selected when a snippet is taken from the list: the letters typed for it are replaced.
  TM_SELECTED_TEXT: () => null,
  CURRENT_YEAR: ({ now }) => String(now.getFullYear()),
  CURRENT_YEAR_SHORT: ({ now }) => String(now.getFullYear()).slice(-2),
  CURRENT_MONTH: ({ now }) => two(now.getMonth() + 1),
  CURRENT_MONTH_NAME: ({ now }) => MONTHS[now.getMonth()]!,
  CURRENT_MONTH_NAME_SHORT: ({ now }) => MONTHS[now.getMonth()]!.slice(0, 3),
  CURRENT_DATE: ({ now }) => two(now.getDate()),
  CURRENT_DAY_NAME: ({ now }) => DAYS[now.getDay()]!,
  CURRENT_DAY_NAME_SHORT: ({ now }) => DAYS[now.getDay()]!.slice(0, 3),
  CURRENT_HOUR: ({ now }) => two(now.getHours()),
  CURRENT_MINUTE: ({ now }) => two(now.getMinutes()),
  CURRENT_SECOND: ({ now }) => two(now.getSeconds()),
  CURRENT_SECONDS_UNIX: ({ now }) => String(Math.floor(now.getTime() / 1000)),
  LINE_COMMENT: ({ lineComment }) => lineComment ?? null,
  BLOCK_COMMENT_START: ({ blockComment }) => blockComment?.open ?? null,
  BLOCK_COMMENT_END: ({ blockComment }) => blockComment?.close ?? null,
};

/** The words of VS Code that are filled in here. The rest become gaps with their own name in them. */
export const WORDS_FILLED_IN = Object.keys(WORDS);

/** Reads the text of a snippet into its parts. Nothing in a snippet is an error: what is no gap is text. */
function partsOf(text: string): Part[] {
  let at = 0;

  /** The parts up to one of the letters that end them, which is left standing. */
  const until = (ends: string): Part[] => {
    const parts: Part[] = [];
    let plain = '';
    const flush = () => {
      if (plain !== '') parts.push({ kind: 'text', text: plain });
      plain = '';
    };
    while (at < text.length && !ends.includes(text[at]!)) {
      const letter = text[at]!;
      // A backslash takes the meaning from `$`, `}` and itself; before anything else it is a backslash.
      if (letter === '\\' && at + 1 < text.length && '$}\\'.includes(text[at + 1]!)) {
        plain += text[at + 1];
        at += 2;
        continue;
      }
      const gap = letter === '$' ? gapAt() : null;
      if (gap) {
        flush();
        parts.push(gap);
      } else {
        plain += letter;
        at += 1;
      }
    }
    flush();
    return parts;
  };

  /** One part of a rewriting, `/find/put/flags`, up to the slash that ends it. */
  const slashed = (): string | null => {
    let read = '';
    for (let to = at; to < text.length; to++) {
      if (text[to] === '\\' && to + 1 < text.length) {
        // An escaped slash is a slash; every other escape belongs to the pattern.
        read += text[to + 1] === '/' ? '/' : text.slice(to, to + 2);
        to += 1;
      } else if (text.startsWith('${', to) && text.indexOf('}', to) > 0) {
        // What a found piece is put back as, `${1:/upcase}`, has a slash of its own.
        const end = text.indexOf('}', to);
        read += text.slice(to, end + 1);
        to = end;
      } else if (text[to] === '/') {
        at = to + 1;
        return read;
      } else if (text[to] === '\n') {
        return null;
      } else {
        read += text[to];
      }
    }
    return null;
  };

  /** `/find/put/flags}` after a name or a number; the caret stands after the first slash. */
  const rewriteAt = (): Rewrite | null => {
    const find = slashed();
    const put = find === null ? null : slashed();
    if (find === null || put === null) return null;
    const flags = /^[a-z]*/.exec(text.slice(at))![0];
    if (text[at + flags.length] !== '}') return null;
    at += flags.length + 1;
    return { find, put, flags };
  };

  /** The gap or the word that starts at the `$` the caret stands on, or `null` when it is a plain `$`. */
  const gapAt = (): Part | null => {
    const from = at;
    const bare = /^\$(?:(\d+)|([A-Za-z_]\w*))/.exec(text.slice(at));
    if (bare) {
      at += bare[0].length;
      return bare[1] !== undefined
        ? { kind: 'gap', number: Number(bare[1]), inside: null }
        : { kind: 'word', name: bare[2]!, inside: null, rewrite: null };
    }
    const braced = /^\$\{(?:(\d+)|([A-Za-z_]\w*))/.exec(text.slice(at));
    if (!braced) return null;
    at += braced[0].length;
    const number = braced[1] === undefined ? null : Number(braced[1]);
    const make = (inside: Part[] | null, rewrite: Rewrite | null = null): Part =>
      number === null ? { kind: 'word', name: braced[2]!, inside, rewrite } : { kind: 'gap', number, inside };
    const next = text[at];
    if (next === '}') {
      at += 1;
      return make(null);
    }
    if (next === ':') {
      at += 1;
      const inside = until('}');
      if (text[at] === '}') {
        at += 1;
        return make(inside);
      }
    } else if (next === '|' && number !== null) {
      // A choice: the first of them is what the gap is filled with.
      const end = text.indexOf('|}', at + 1);
      if (end > 0 && !text.slice(at, end).includes('\n')) {
        const first = /^((?:\\.|[^,|\\])*)/.exec(text.slice(at + 1, end))![1]!.replace(/\\([,|\\])/g, '$1');
        at = end + 2;
        return make([{ kind: 'text', text: first }]);
      }
    } else if (next === '/') {
      at += 1;
      const rewrite = rewriteAt();
      // A gap that is rewritten as it is typed is a gap: the rewriting is not done here.
      if (rewrite) return make(null, rewrite);
    }
    // Not a gap after all: the `$` is a letter like any other.
    at = from;
    return null;
  };

  const parts = until('');
  return parts;
}

/** How a part of what was found is written: as it is, or in other letters. */
function shaped(found: string, how: string | undefined): string {
  if (how === 'upcase') return found.toUpperCase();
  if (how === 'downcase') return found.toLowerCase();
  if (how === 'capitalize') return found.slice(0, 1).toUpperCase() + found.slice(1);
  return found;
}

/** A word rewritten the way its snippet asks: what `find` finds is replaced by `put`. */
function rewritten(value: string, rewrite: Rewrite): string {
  let pattern: RegExp;
  try {
    pattern = new RegExp(rewrite.find, rewrite.flags.replace(/[^gimsu]/g, ''));
  } catch {
    // No pattern after all: the word stays as it is.
    return value;
  }
  return value.replace(pattern, (...found) => {
    const groups = found.slice(
      0,
      found.findIndex((one) => typeof one === 'number'),
    ) as (string | undefined)[];
    return rewrite.put
      .replace(/\$\{(\d+):\/(\w+)\}|\$\{(\d+)\}|\$(\d+)/g, (_, shapedAt, how, bracedAt, bareAt) =>
        shaped(groups[Number(shapedAt ?? bracedAt ?? bareAt)] ?? '', how as string | undefined),
      )
      .replace(/\\(.)/g, '$1');
  });
}

/** Text as the editor takes it where it must stay text: a brace is not the start or the end of a gap. */
const asText = (text: string) => text.replace(/[{}]/g, '\\$&');

/**
 * A snippet in the editor's own form: `${1:name}` for a gap, braces of the text escaped, and a
 * tab at the start of a line for one step of indentation. `around` fills in the words about the
 * file and the day.
 */
export function snippetTemplate(text: string, around: Around): string {
  const parts = partsOf(text.replace(/\r\n?/g, '\n'));
  /** What each numbered gap is filled with at first: said where the gap comes first with something in it. */
  const filled = new Map<number, string>();
  /** The gaps that got a number of their own because they were written by name. */
  const named = new Map<string, number>();
  let highest = 0;
  const count = (all: Part[]) => {
    for (const part of all) {
      if (part.kind === 'gap') highest = Math.max(highest, part.number);
      if (part.kind !== 'text' && part.inside) count(part.inside);
    }
  };
  count(parts);

  /** A word filled in, or `null` for one the editor has nothing for. */
  const wordOf = (part: Extract<Part, { kind: 'word' }>): string | null => {
    const value = WORDS[part.name]?.(around) ?? null;
    return value === null || !part.rewrite ? value : rewritten(value, part.rewrite);
  };

  /** The parts as plain text, the way they read once the snippet is taken. */
  const plain = (all: Part[]): string =>
    all
      .map((part) => {
        if (part.kind === 'text') return part.text;
        if (part.kind === 'gap') return part.inside ? plain(part.inside) : (filled.get(part.number) ?? '');
        return wordOf(part) ?? (part.inside ? plain(part.inside) : part.name);
      })
      .join('');

  const remember = (all: Part[]) => {
    for (const part of all) {
      if (part.kind === 'text') continue;
      if (part.inside) remember(part.inside);
      if (part.kind === 'gap' && part.inside && !filled.has(part.number)) filled.set(part.number, plain(part.inside));
    }
  };
  remember(parts);

  /** A gap as the editor writes it. A word with braces or a line break in it cannot stand inside: it stands before. */
  const gap = (number: number, word: string) =>
    /[{}\n]/.test(word) ? `${asText(word)}\${${number}}` : `\${${number}${word === '' ? '' : `:${word}`}}`;

  const written = (all: Part[]): string =>
    all
      .map((part) => {
        if (part.kind === 'text') return asText(part.text);
        if (part.kind === 'word') {
          const value = wordOf(part);
          if (value !== null) return asText(value);
          // What the snippet gives in its place, with the gaps that are in it.
          if (part.inside) return written(part.inside);
          // A word nobody knows is a gap with the word in it, so it is seen and written over.
          if (!named.has(part.name)) named.set(part.name, (highest += 1));
          return gap(named.get(part.name)!, part.name);
        }
        const within = part.inside?.some((one) => one.kind === 'gap' || (one.kind === 'word' && wordOf(one) === null));
        if (part.inside && within) {
          // Gaps inside the word of a gap: the outer one takes the text before the first of them.
          const first = part.inside.findIndex(
            (one) => one.kind === 'gap' || (one.kind === 'word' && wordOf(one) === null),
          );
          return gap(part.number, plain(part.inside.slice(0, first))) + written(part.inside.slice(first));
        }
        return gap(part.number, filled.get(part.number) ?? '');
      })
      .join('');

  const template = written(parts);
  // Without a place of its own for the caret, it ends up after the snippet once the gaps are walked.
  const hasGaps = /\$\{\d+/.test(template);
  return hasGaps && !/\$\{0[:}]/.test(template) ? `${template}\${0}` : template;
}

/**
 * A snippet written with spaces for its indentation, with a tab for each step instead, so the
 * editor indents it as the file it is taken in is indented. A step is as wide as the least
 * indented line; where the lines do not fit such a step, the text stays as it was written.
 */
export function stepsForSpaces(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const widths = lines.map((line) => /^ +(?=\S)/.exec(line)?.[0].length ?? 0).filter((width) => width > 0);
  if (widths.length === 0) return lines.join('\n');
  const step = Math.min(...widths);
  if (widths.some((width) => width % step !== 0)) return lines.join('\n');
  return lines.map((line) => line.replace(/^ +(?=\S)/, (spaces) => '\t'.repeat(spaces.length / step))).join('\n');
}
