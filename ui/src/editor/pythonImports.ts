import type { Change } from './lspText';

/**
 * Modules of Python that a file does not import yet, and names inside them,
 * offered while they are typed, with the line that imports them.
 *
 * The language server offers a module to import only once it has read it, and
 * it reads a module when some open file imports it. So the first `@pytest` of
 * a project got no suggestion at all, and neither did `StaticFiles` in a
 * project on FastAPI that had not imported `fastapi.staticfiles` yet. The core
 * lists what a task can import: the modules (what is installed in its
 * environment, its own packages, the usual modules of Python) and the names
 * in the modules of the packages the project uses and of the project itself.
 * From those lists the editor offers the names itself, and fixes a name the
 * server calls unknown by importing it.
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
  // An import that ends in a backslash goes on with the next line.
  let carriedOn = false;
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
    } else if (carriedOn) {
      carriedOn = bare.endsWith('\\');
      if (!carriedOn) place = end;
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
      else if (bare.endsWith('\\')) carriedOn = true;
      else place = end;
    } else {
      // The first statement that is no import: the head of the file is over.
      break;
    }
    at = end;
  }
  return place;
}

/**
 * The line to put in at `importPlace`, with the breaks it needs around it: `import module`,
 * or `from module import name` when a name of the module is wanted.
 */
export function importLine(text: string, place: number, module: string, name?: string): string {
  const before = place > 0 && text[place - 1] !== '\n' ? '\n' : '';
  return `${before}${name ? `from ${module} import ${name}` : `import ${module}`}\n`;
}

/**
 * What adding a name to the `from module import …` a file already has changes, or `null` when
 * the head of the file has no such line that can be added to. A list in brackets over several
 * lines gets the name on a line of its own, written like the lines above it; any other gets it
 * after the last name. Nothing changes when the line imports the name, or everything (`*`), already.
 */
function addedToImport(text: string, head: number, module: string, name: string): Change[] | null {
  const from = new RegExp(`^from[ \\t]+${module.replace(/\./g, '\\.')}[ \\t]+import[ \\t]*`, 'm').exec(
    text.slice(0, head),
  );
  if (!from) return null;
  const at = from.index + from[0].length;
  const lineEndFrom = (place: number) => {
    const end = text.indexOf('\n', place);
    return end < 0 ? text.length : end;
  };
  const has = (names: string) =>
    names
      .replace(/#.*$/gm, '')
      .split(',')
      .some((part) => bound(part) === name);

  if (text[at] !== '(') {
    const lineEnd = lineEndFrom(at);
    const code = text.slice(at, lineEnd).replace(/#.*$/, '').trimEnd();
    // Nothing after `import` yet, or a line that goes on after a backslash: not one to write into.
    if (code === '' || code.endsWith('\\')) return null;
    if (code === '*' || has(code)) return [];
    const end = at + code.length;
    return [{ from: end, to: end, insert: code.endsWith(',') ? ` ${name}` : `, ${name}` }];
  }

  // In brackets: where the last name ends, and whether a comma follows it.
  let close = -1;
  let last = -1;
  for (let index = at + 1; index < text.length; index++) {
    const letter = text[index]!;
    if (letter === '#') index = lineEndFrom(index) - 1;
    else if (letter === ')') {
      close = index;
      break;
    } else if (!/\s/.test(letter)) last = index;
  }
  if (close < 0) return null;
  if (has(text.slice(at + 1, close))) return [];
  if (last < 0) return [{ from: at + 1, to: at + 1, insert: name }];
  const comma = text[last] === ',';
  const lineEnd = lineEndFrom(last);
  // The bracket closes on the line of the last name: the name goes in front of it.
  if (close < lineEnd) return [{ from: last + 1, to: last + 1, insert: comma ? ` ${name}` : `, ${name}` }];
  const lineStart = text.lastIndexOf('\n', last) + 1;
  // Set in like the name above it. A name on the line of `from` itself says nothing about that.
  const indent = lineStart > from.index ? /^[ \t]*/.exec(text.slice(lineStart))![0] : '    ';
  return comma
    ? [{ from: lineEnd, to: lineEnd, insert: `\n${indent}${name},` }]
    : [
        { from: last + 1, to: last + 1, insert: ',' },
        { from: lineEnd, to: lineEnd, insert: `\n${indent}${name}` },
      ];
}

/**
 * What importing a name of a module changes in a file: the name joins the `from module import …`
 * the head of the file has, or else a line of its own goes under the imports.
 */
export function nameImport(text: string, module: string, name: string): Change[] {
  const head = importPlace(text);
  return (
    addedToImport(text, head, module, name) ?? [{ from: head, to: head, insert: importLine(text, head, module, name) }]
  );
}

/**
 * The modules to offer for what was typed: those whose name starts with it, that the file does
 * not import and nobody else offers already. At least two letters: one letter names too many.
 */
export function modulesToOffer(typed: string, modules: string[], taken: Set<string>): string[] {
  if (typed.length < 2) return [];
  return modules.filter((name) => name.startsWith(typed) && !taken.has(name)).slice(0, 20);
}

/** A name the core lists as one a task can import: where from, and whether the module is the project's own. */
export type Importable = { name: string; module: string; own: boolean };

/** What the server offers already for the word being typed: a name, and the module its import would name, if any. */
export type Served = { label: string; module: string | null };

/**
 * The module a file of the task is, by its path: `app.models` for `app/models.py`, `app` for
 * `app/__init__.py`. A folder `src` at the top is where the modules start. `null` for a file
 * that nobody imports by name. The core names the project's own modules the same way.
 */
export function moduleOfPath(path: string): string | null {
  const parts = path.split('/');
  const file = parts.pop() ?? '';
  if (!file.endsWith('.py')) return null;
  if (parts[0] === 'src') parts.shift();
  const stem = file.slice(0, -3);
  if (stem !== '__init__') parts.push(stem);
  return parts.length > 0 && parts.every((part) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(part)) ? parts.join('.') : null;
}

/**
 * The module a completion of the server would import from, or `null` when it imports nothing.
 * Pyright marks such a completion "Auto-import" and names the module beside the label.
 */
export function importedBy(item: { detail?: unknown; labelDetails?: { description?: unknown } }): string | null {
  const module = item?.labelDetails?.description;
  return item?.detail === 'Auto-import' && typeof module === 'string' && module !== '' ? module : null;
}

/** What is written beside a name that brings its import along. */
export function importDetail(module: string): string {
  return `Auto-import from ${module}`;
}

/**
 * Where a name that brings its import stands among the suggestions: after what the file
 * itself knows, the project's own modules first, then the packages the project uses, then
 * the rest (what the server found in other packages, and whole modules).
 */
export function importRank(module: string, own: boolean, used: Set<string>): number {
  if (own) return -4;
  return used.has(module.split('.')[0]!) ? -5 : -10;
}

/**
 * What suggestions that bring an import are ordered by among themselves, where nothing else
 * tells them apart: a name the top of a package passes on before one from deep inside it, then
 * by the name, then by the module. The server's own and the editor's are ordered the same way,
 * so they stand mixed, not one kind after the other.
 */
export function importOrder(name: string, module: string): string {
  const depth = module.split('.').length - 1;
  return `${String(depth).padStart(2, '0')} ${name} ${module}`;
}

/**
 * The names to offer of those the core found: not what the file imports already, not what the
 * file's own module defines, and not what the server offers itself, as a name it knows without
 * an import or as the same name from the same module. A name that several modules have stays
 * once for each.
 */
export function namesToOffer(
  found: Importable[],
  taken: Set<string>,
  ownModule: string | null,
  served: Served[],
): Importable[] {
  const known = new Set(served.filter((one) => one.module === null).map((one) => one.label));
  const imported = new Set(served.filter((one) => one.module !== null).map((one) => `${one.label} ${one.module}`));
  const seen = new Set<string>();
  return found.filter((one) => {
    const key = `${one.name} ${one.module}`;
    if (taken.has(one.name) || one.module === ownModule || known.has(one.name) || imported.has(key) || seen.has(key))
      return false;
    seen.add(key);
    return true;
  });
}

/** What kind of thing a name most likely is, by how it is written: `LIMIT`, `StaticFiles`, `get_db`. */
export function kindOfName(name: string): 'constant' | 'class' | 'variable' {
  if (/^[\p{Lu}\p{N}_]+$/u.test(name) && name.length > 1) return 'constant';
  return /^\p{Lu}/u.test(name) ? 'class' : 'variable';
}

/**
 * The name a problem calls unknown, or `null` when the problem is about something else.
 * Pyright says `"StaticFiles" is not defined`; pyflakes, which pylsp runs, `undefined name 'StaticFiles'`.
 */
export function undefinedName(message: string): string | null {
  const name = '([\\p{L}_][\\p{L}\\p{N}_]*)';
  const found =
    new RegExp(`^"${name}" is not defined$`, 'u').exec(message) ??
    new RegExp(`^undefined name '${name}'$`, 'u').exec(message);
  return found?.[1] ?? null;
}

/** What a fix that imports a name is called. */
export function importTitle(name: string, module: string): string {
  return `Import ${name} from ${module}`;
}
