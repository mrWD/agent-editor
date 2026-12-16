import { foldEffect, foldService } from '@codemirror/language';
import { Facet, StateField, type EditorState, type Extension } from '@codemirror/state';

/**
 * The imports at the head of a file, as one stretch that folds.
 *
 * Every import is a statement of its own, so the language of a file names no
 * stretch that holds them all, and they take the first screen of nearly every
 * file. Here they are found by how their lines begin: what stands before them
 * (a comment, the text that describes a module, `"use strict"`, `package`) is
 * passed over, and the block runs from the first import to the last one, with
 * the empty lines and comments in between.
 *
 * Only the imports at the head are this block: one further down, inside a
 * function or under a condition, belongs to the code around it.
 */

/** The families of languages whose imports are told apart the same way. */
export type ImportKind = 'python' | 'script' | 'java' | 'kotlin' | 'go' | 'rust' | 'swift' | 'c';

/** Where the block is: its first and last line, counted from 1, and how many imports it holds. */
export type ImportBlock = { first: number; last: number; count: number };

type Rules = {
  /** How a line of comment begins. */
  comment: string;
  /** Whether comments are also written between two marks, over several lines. */
  blockComments: boolean;
  /** A line that begins an import. */
  start: RegExp;
  /** A line that may stand before the imports and is no import. */
  before?: RegExp;
  /** A line that may stand between two imports, such as an attribute of the next one. */
  between?: RegExp;
  /** An import ends with this mark and not before it, however its lines are broken. */
  endsWith?: RegExp;
  /** A line that ends like this goes on in the next one. */
  goesOn?: RegExp;
};

const RULES: Record<ImportKind, Rules> = {
  python: {
    comment: '#',
    blockComments: false,
    start: /^(?:import|from)\s+\S/,
    before: /^from\s+__future__\s+import\b/,
    goesOn: /\\$/,
  },
  script: {
    comment: '//',
    blockComments: true,
    // `import(…)` and `import.meta` are calls, not imports.
    start: /^import\b(?!\s*[(.])|^(?:(?:const|let|var)\s+[^=]+=\s*)?require\s*\(/,
    before: /^(['"])use [\w ]+\1\s*;?\s*$/,
    goesOn: /(?:,|\bfrom|^import|^import\s+type)$/,
  },
  java: {
    comment: '//',
    blockComments: true,
    start: /^import\s+\S/,
    before: /^package\s+[\w.]+\s*;/,
    endsWith: /;$/,
  },
  kotlin: { comment: '//', blockComments: true, start: /^import\s+\S/, before: /^(?:package\s+\S|@file:)/ },
  go: { comment: '//', blockComments: true, start: /^import\b/, before: /^package\s+\w+/ },
  rust: {
    comment: '//',
    blockComments: true,
    start: /^(?:pub(?:\s*\([^)]*\))?\s+)?use\s+\S|^extern\s+crate\s+\w/,
    before: /^#!\[/,
    between: /^#\[/,
    endsWith: /;$/,
  },
  swift: { comment: '//', blockComments: true, start: /^(?:@\w+(?:\([^)]*\))?\s+)*import\s+\S/ },
  c: {
    comment: '//',
    blockComments: true,
    start: /^#\s*include\b/,
    // What guards a header against being read twice stands before its includes.
    before: /^#\s*(?:pragma\s+once\b|ifndef\s+\w+\s*$|define\s+\w+\s*$)/,
  },
};

const KINDS: Record<string, ImportKind> = {
  py: 'python',
  pyi: 'python',
  js: 'script',
  jsx: 'script',
  mjs: 'script',
  cjs: 'script',
  ts: 'script',
  tsx: 'script',
  mts: 'script',
  cts: 'script',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  go: 'go',
  rs: 'rust',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'c',
  cc: 'c',
  hpp: 'c',
};

/** The family a file's imports are told apart by, judged by its name; `null` for a file whose imports the editor does not know. */
export function importKindOf(path: string): ImportKind | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (KINDS[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}

/** How far down a file the imports are looked for. A head longer than this is no head. */
const HEAD_MOST = 2000;
/** How many lines one import may run over before it is taken for broken and ended where it began. */
const IMPORT_MOST = 400;

const TEXTS = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`/g;

/** A line without what is written in its texts and after its comment mark: only brackets and words of the code are left. */
function bare(text: string, rules: Rules): string {
  let code = text.replace(TEXTS, '""');
  if (rules.blockComments) code = code.replace(/\/\*.*?\*\//g, '');
  const comment = code.indexOf(rules.comment);
  return (comment < 0 ? code : code.slice(0, comment)).trim();
}

/**
 * The imports at the head of a text, or `null` when it begins with something else. `lineAt` gives
 * the line with a number from 1 to `lines`.
 */
export function importBlock(lines: number, lineAt: (number: number) => string, kind: ImportKind): ImportBlock | null {
  const rules = RULES[kind];
  const most = Math.min(lines, HEAD_MOST);

  /**
   * The last line of the statement that begins on line `from`: brackets it opens are closed by
   * then. `anImport`: it also ends the way the language ends an import, and not before.
   */
  const endOf = (from: number, anImport: boolean): number => {
    let depth = 0;
    for (let number = from; number <= most && number < from + IMPORT_MOST; number++) {
      const code = bare(lineAt(number), rules);
      for (const letter of code) {
        if (letter === '(' || letter === '[' || letter === '{') depth++;
        else if (letter === ')' || letter === ']' || letter === '}') depth--;
      }
      if (depth > 0) continue;
      if (anImport && rules.endsWith ? rules.endsWith.test(code) : !rules.goesOn?.test(code)) return number;
    }
    return from;
  };

  /** The first line from `from` on that is neither empty nor a comment, nor one of `also`. */
  const pastQuiet = (from: number, also?: RegExp): number => {
    let number = from;
    while (number <= most) {
      const text = lineAt(number).trim();
      if (text === '' || text.startsWith(rules.comment) || also?.test(text)) {
        number++;
      } else if (rules.blockComments && text.startsWith('/*')) {
        let end = number;
        while (end <= most && !lineAt(end).includes('*/')) end++;
        // A comment with code after its end on the same line: that line is code.
        if (
          end > most ||
          lineAt(end)
            .slice(lineAt(end).indexOf('*/') + 2)
            .trim() !== ''
        )
          return number;
        number = end + 1;
      } else {
        return number;
      }
    }
    return number;
  };

  /** The line after the text that describes a Python module, when one begins on line `from`; else `from`. */
  const pastDocstring = (from: number): number => {
    const opened = /^[rRuU]?("""|''')/.exec(lineAt(from));
    if (!opened) return /^[rRuU]?(["']).*\1\s*$/.test(lineAt(from)) ? from + 1 : from;
    const quotes = opened[1]!;
    if (lineAt(from).indexOf(quotes, opened[0].length) >= 0) return from + 1;
    for (let number = from + 1; number <= most; number++) if (lineAt(number).includes(quotes)) return number + 1;
    return from;
  };

  // A line that says which program runs the file stands before everything.
  let at = lines >= 1 && lineAt(1).startsWith('#!') ? 2 : 1;
  let describedYet = kind !== 'python';
  for (;;) {
    at = pastQuiet(at);
    if (at > most) return null;
    if (!describedYet) {
      describedYet = true;
      const after = pastDocstring(at);
      if (after !== at) {
        at = after;
        continue;
      }
    }
    if (!rules.before?.test(lineAt(at))) break;
    at = endOf(at, false) + 1;
  }
  if (!rules.start.test(lineAt(at))) return null;

  const block: ImportBlock = { first: at, last: at, count: 0 };
  for (;;) {
    block.last = endOf(at, true);
    block.count++;
    at = pastQuiet(block.last + 1, rules.between);
    if (at > most || !rules.start.test(lineAt(at))) return block;
  }
}

/** The family of the file an editor holds. No file gives two. */
const kindOfFile = Facet.define<ImportKind, ImportKind | null>({ combine: (given) => given[0] ?? null });

/** The block of the text as it is now. Found anew when the text changes: a head is short. */
const blockOfFile = StateField.define<ImportBlock | null>({
  create: (state) => find(state),
  update: (block, tr) => (tr.docChanged ? find(tr.state) : block),
});

function find(state: EditorState): ImportBlock | null {
  const kind = state.facet(kindOfFile);
  return kind ? importBlock(state.doc.lines, (number) => state.doc.line(number).text, kind) : null;
}

/**
 * What folding the imports of a file hides: from the end of the first import's line to the end of
 * the last import. `null` for a file without imports at its head, and for a single import: there
 * is nothing to fold away then.
 */
export function importsRange(state: EditorState): { from: number; to: number } | null {
  const block = state.field(blockOfFile, false);
  if (!block || block.count < 2) return null;
  const from = state.doc.line(block.first).to;
  const to = state.doc.line(block.last).to;
  return to > from ? { from, to } : null;
}

/** The file with its imports folded, as it is shown when Settings say a file opens that way. */
export function withImportsFolded(state: EditorState): EditorState {
  const range = importsRange(state);
  return range ? state.update({ effects: foldEffect.of(range) }).state : state;
}

/** Makes the imports at the head of a file fold as one stretch, from the line of the first one. */
export function importFolding(kind: ImportKind | null): Extension {
  if (!kind) return [];
  return [
    kindOfFile.of(kind),
    blockOfFile,
    foldService.of((state, lineStart) => {
      const range = importsRange(state);
      return range && state.doc.lineAt(range.from).from === lineStart ? range : null;
    }),
  ];
}
