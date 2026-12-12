/**
 * Modules of Python that a file does not import yet, offered while their name
 * is typed, with the line that imports them.
 *
 * The language server offers a module to import only once it has read it, and
 * it reads a module when some open file imports it. So the first `@pytest` of
 * a project got no suggestion at all. The core lists what a task can import
 * (what is installed in its environment, its own packages, the usual modules
 * of Python); from that list the editor offers the names itself.
 */

/** One name an `import` line binds: `import a.b as c` binds `c`, `import a.b` binds `a`. */
const bound = (part: string): string | null => {
  const words = part.trim().split(/\s+as\s+/);
  const name = (words[1] ?? words[0]!.split('.')[0]!).trim();
  return /^[A-Za-z_]\w*$/.test(name) ? name : null;
};

/** The names the imports of a file already bind, wherever in the file they stand. */
export function importedNames(text: string): Set<string> {
  const names = new Set<string>();
  // An import in brackets may run over several lines: the lines are joined first.
  const joined = text.replace(/\(([^)]*)\)/g, (_, inside: string) => inside.replace(/\s*\n\s*/g, ' '));
  for (const raw of joined.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const plain = /^import\s+(.+)$/.exec(line);
    const from = /^from\s+\S+\s+import\s+(.+)$/.exec(line);
    const list = plain?.[1] ?? from?.[1];
    if (!list) continue;
    for (const part of list.split(',')) {
      const name = bound(part);
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Where a new `import` line goes, as a place in the text: under the last import at the head of
 * the file. A file without imports gets it under what must stay first: the line that names the
 * interpreter, comments at the top, the text that describes the module, `from __future__`.
 */
export function importPlace(text: string): number {
  let at = 0;
  let place = 0;
  let inDoc: string | null = null;
  let inBrackets = false;
  let seenCode = false;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const end = at + line.length + (index < lines.length - 1 ? 1 : 0);
    const bare = line.trim();
    if (inDoc) {
      if (bare.includes(inDoc)) {
        inDoc = null;
        place = end;
      }
    } else if (inBrackets) {
      if (bare.includes(')')) {
        inBrackets = false;
        place = end;
      }
    } else if (bare === '' || bare.startsWith('#')) {
      // Comments and empty lines over the first statement stay over the import.
      if (!seenCode && bare !== '') place = end;
    } else if (!seenCode && /^[rRuUbB]{0,2}("""|''')/.test(bare)) {
      const quotes = bare.includes('"""') ? '"""' : "'''";
      const after = bare.slice(bare.indexOf(quotes) + 3);
      if (after.includes(quotes)) place = end;
      else inDoc = quotes;
      seenCode = true;
    } else if (/^(import|from)\s/.test(line)) {
      seenCode = true;
      if (bare.includes('(') && !bare.includes(')')) inBrackets = true;
      else place = end;
    } else {
      // The first statement that is no import: the head of the file is over.
      break;
    }
    at = end;
  }
  return place;
}

/** The line to put in at `importPlace`, with the breaks it needs around it. */
export function importLine(text: string, place: number, module: string): string {
  const before = place > 0 && text[place - 1] !== '\n' ? '\n' : '';
  return `${before}import ${module}\n`;
}

/**
 * The modules to offer for what was typed: those whose name starts with it, that the file does
 * not import and nobody else offers already. At least two letters: one letter names too many.
 */
export function modulesToOffer(typed: string, modules: string[], taken: Set<string>): string[] {
  if (typed.length < 2) return [];
  return modules.filter((name) => name.startsWith(typed) && !taken.has(name)).slice(0, 20);
}
