import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import {
  carried,
  changesOf,
  completionType,
  couldMean,
  editsOfFile,
  firstLocation,
  fixesOf,
  hoverText,
  offsetAt,
  pathInRoot,
  positionAt,
  pythonWords,
  sameAddress,
  severityOf,
  uriOf,
  type PythonUse,
} from './lspText';

const doc = Text.of(['const a = 1;', '', '  return a;']);

/** The text after the changes, applied the way the editor applies them: all against the old text. */
function apply(text: Text, changes: { from: number; to: number; insert: string }[]): string {
  let result = text.toString();
  for (const change of [...changes].sort((a, b) => b.from - a.from)) {
    result = result.slice(0, change.from) + change.insert + result.slice(change.to);
  }
  return result;
}

describe('places in a file', () => {
  it('turns an offset into a line and a character, and back', () => {
    expect(positionAt(doc, 0)).toEqual({ line: 0, character: 0 });
    expect(positionAt(doc, 6)).toEqual({ line: 0, character: 6 });
    expect(positionAt(doc, 13)).toEqual({ line: 1, character: 0 });
    expect(positionAt(doc, doc.length)).toEqual({ line: 2, character: 11 });
    for (const offset of [0, 6, 12, 13, 14, 20, doc.length]) {
      expect(offsetAt(doc, positionAt(doc, offset))).toBe(offset);
    }
  });

  it('pulls a place of an older, longer text back into the file', () => {
    expect(offsetAt(doc, { line: 0, character: 99 })).toBe(12);
    expect(offsetAt(doc, { line: 99, character: 0 })).toBe(doc.length);
    expect(offsetAt(doc, { line: -1, character: -5 })).toBe(0);
    expect(offsetAt(doc, undefined)).toBe(0);
  });
});

describe('addresses of files', () => {
  const root = 'file:///work/my%20shop';

  it('names a file of the task by the address of its folder', () => {
    expect(uriOf(root, 'src/app.ts')).toBe('file:///work/my%20shop/src/app.ts');
    expect(uriOf(`${root}/`, 'src/a b/[id].ts')).toBe('file:///work/my%20shop/src/a%20b/%5Bid%5D.ts');
  });

  it('reads an address back as a path from the folder, however the server spells it', () => {
    expect(pathInRoot(root, 'file:///work/my%20shop/src/app.ts')).toBe('src/app.ts');
    expect(pathInRoot(root, uriOf(root, 'src/a b/[id].ts'))).toBe('src/a b/[id].ts');
    // The same place with other escapes, and a Windows drive in either case.
    expect(pathInRoot('file:///work/(shop)', 'file:///work/%28shop%29/a.ts')).toBe('a.ts');
    expect(pathInRoot('file:///C:/work', 'file:///c%3A/work/src/a.ts')).toBe('src/a.ts');
  });

  it('says no to every place outside the folder', () => {
    expect(pathInRoot(root, 'file:///work/other/app.ts')).toBeNull();
    expect(pathInRoot(root, 'file:///work/my%20shop-two/app.ts')).toBeNull();
    expect(pathInRoot(root, 'file:///work/my%20shop/../secret.txt')).toBeNull();
    expect(pathInRoot(root, 'file:///work/my%20shop')).toBeNull();
    expect(pathInRoot(root, 'https://example.com/work/my%20shop/a.ts')).toBeNull();
    expect(pathInRoot(root, 'untitled:1')).toBeNull();
  });
});

describe('what a server says', () => {
  it('reads how bad a problem is', () => {
    expect([1, 2, 3, 4, undefined].map(severityOf)).toEqual(['error', 'warning', 'info', 'hint', 'error']);
  });

  it('reads the kind of a completion', () => {
    expect([3, 6, 7, 14, 99, undefined].map(completionType)).toEqual([
      'function',
      'variable',
      'class',
      'keyword',
      undefined,
      undefined,
    ]);
  });

  it('reads hover text in each of the shapes servers send', () => {
    expect(hoverText({ kind: 'markdown', value: '**limits**' })).toEqual({ text: '**limits**', markdown: true });
    expect(hoverText({ kind: 'plaintext', value: 'a < b' })).toEqual({ text: 'a < b', markdown: false });
    expect(hoverText('plain words')).toEqual({ text: 'plain words', markdown: true });
    expect(hoverText([{ language: 'ts', value: 'const a: number' }, 'The first one.'])).toEqual({
      text: '```ts\nconst a: number\n```\n\nThe first one.',
      markdown: true,
    });
    expect(hoverText({ kind: 'markdown', value: '  ' })).toBeNull();
    expect(hoverText(null)).toBeNull();
    expect(hoverText([])).toBeNull();
  });

  it('finds where a definition is in each of the shapes servers send', () => {
    const range = { start: { line: 4, character: 13 }, end: { line: 4, character: 19 } };
    expect(firstLocation({ uri: 'file:///a.ts', range })).toEqual({ uri: 'file:///a.ts', line: 4, character: 13 });
    expect(
      firstLocation([
        { uri: 'file:///b.ts', range },
        { uri: 'file:///c.ts', range },
      ])?.uri,
    ).toBe('file:///b.ts');
    expect(
      firstLocation([
        { targetUri: 'file:///d.ts', targetRange: range, targetSelectionRange: range, originSelectionRange: range },
      ]),
    ).toEqual({ uri: 'file:///d.ts', line: 4, character: 13 });
    expect(firstLocation(null)).toBeNull();
    expect(firstLocation([])).toBeNull();
    expect(firstLocation({ range })).toBeNull();
  });
});

describe('edits of a formatter', () => {
  it('become changes to the text they were made for', () => {
    const text = Text.of(['a  ', 'b', 'c \t']);
    const edits = [
      { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: '' },
      { range: { start: { line: 2, character: 1 }, end: { line: 2, character: 3 } }, newText: '' },
    ];
    const changes = changesOf(text, edits);
    expect(changes).toEqual([
      { from: 1, to: 3, insert: '' },
      { from: 7, to: 9, insert: '' },
    ]);
    expect(apply(text, changes)).toBe('a\nb\nc');
  });

  it('cut a whole file sent back down to what really changed', () => {
    const text = Text.of(['const a = 1;', 'const  b = 2;', 'const c = 3;']);
    const whole = { start: { line: 0, character: 0 }, end: { line: 99, character: 0 } };
    const changes = changesOf(text, [{ range: whole, newText: 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;' }]);
    // One space goes; the caret, wherever it is outside that space, stays where it was.
    expect(changes).toHaveLength(1);
    expect(changes[0]!.to - changes[0]!.from).toBe(1);
    expect(changes[0]!.insert).toBe('');
    expect(apply(text, changes)).toBe('const a = 1;\nconst b = 2;\nconst c = 3;');
  });

  it('leave out edits that change nothing, and answers that are not edits', () => {
    const text = Text.of(['same']);
    const all = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } };
    expect(changesOf(text, [{ range: all, newText: 'same' }])).toEqual([]);
    expect(changesOf(text, null)).toEqual([]);
    expect(changesOf(text, [{ newText: 'x' }, { range: all }, null])).toEqual([]);
  });
});

describe('what was typed against a completion', () => {
  it('matches letters in order, in either case', () => {
    expect(couldMean('practiceAlpha', 'prac')).toBe(true);
    expect(couldMean('practiceAlpha', 'pA')).toBe(true);
    expect(couldMean('practiceAlpha', '')).toBe(true);
    expect(couldMean('practiceAlpha', 'ord')).toBe(false);
    expect(couldMean('abc', 'cba')).toBe(false);
  });
});

describe('edits made for an older text', () => {
  const base = Text.of(['import os', '', 'x = HTTPEx', 'y = 2']);
  const importEdit = { from: 9, to: 9, insert: '\nfrom fastapi import HTTPException' };

  it('stay where they are when the text is the same', () => {
    expect(carried(base, base, [importEdit])).toEqual([importEdit]);
    expect(carried(base, Text.of(base.toJSON()), [importEdit])).toEqual([importEdit]);
  });

  it('stay where they are when the text changed after them', () => {
    const now = Text.of(['import os', '', 'x = HTTPException', 'y = 2']);
    expect(carried(base, now, [importEdit])).toEqual([importEdit]);
    expect(apply(now, carried(base, now, [importEdit]))).toBe(
      'import os\nfrom fastapi import HTTPException\n\nx = HTTPException\ny = 2',
    );
  });

  it('move with the text when it changed before them', () => {
    const now = Text.of(['import os', '', 'x = HTTPException', 'y = 2']);
    const later = { from: base.length - 1, to: base.length, insert: '3' };
    expect(apply(now, carried(base, now, [later]))).toBe('import os\n\nx = HTTPException\ny = 3');
  });

  it('are left out when they touch what changed', () => {
    const now = Text.of(['import os', '', 'x = HTTPException', 'y = 2']);
    // From inside the word that was being typed to past its end, which is where the text grew.
    const inside = { from: 19, to: 23, insert: 'Other' };
    expect(carried(base, now, [inside, importEdit])).toEqual([importEdit]);
  });

  it('are not led astray by letters that repeat around the change', () => {
    const before = Text.of(['aaa', 'end']);
    const after = Text.of(['aaaaa', 'end']);
    const atEnd = { from: before.length, to: before.length, insert: '!' };
    expect(apply(after, carried(before, after, [atEnd]))).toBe('aaaaa\nend!');
    const atStart = { from: 0, to: 0, insert: '!' };
    expect(apply(after, carried(before, after, [atStart]))).toBe('!aaaaa\nend');
  });
});

describe('quick fixes', () => {
  const here = 'file:///work/task/src/app.ts';
  const isThisFile = (uri: string) => sameAddress(uri, here);
  const edit = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import a;\n' };

  it('tells one address from another however they are spelled', () => {
    expect(sameAddress('file:///work/a%20b/c.ts', 'file:///work/a b/c.ts')).toBe(true);
    expect(sameAddress('file:///C:/work/a.ts', 'file:///c:/work/a.ts')).toBe(true);
    expect(sameAddress('file:///work/a.ts', 'file:///work/b.ts')).toBe(false);
    expect(sameAddress('untitled:one', 'untitled:one')).toBe(false);
  });

  it('reads the edits to a file from either shape of a workspace edit', () => {
    expect(editsOfFile({ changes: { [here]: [edit] } }, isThisFile)).toEqual({ edits: [edit], elsewhere: false });
    expect(
      editsOfFile({ documentChanges: [{ textDocument: { uri: here, version: 3 }, edits: [edit] }] }, isThisFile),
    ).toEqual({ edits: [edit], elsewhere: false });
    expect(editsOfFile(null, isThisFile)).toEqual({ edits: [], elsewhere: false });
  });

  it('says when an edit reaches other files', () => {
    const other = 'file:///work/task/src/other.ts';
    expect(editsOfFile({ changes: { [here]: [edit], [other]: [edit] } }, isThisFile)).toEqual({
      edits: [edit],
      elsewhere: true,
    });
    expect(editsOfFile({ changes: { [other]: [] } }, isThisFile).elsewhere).toBe(false);
    // A file made, renamed or removed counts as another file.
    expect(
      editsOfFile(
        {
          documentChanges: [
            { kind: 'create', uri: other },
            { textDocument: { uri: here }, edits: [edit] },
          ],
        },
        isThisFile,
      ),
    ).toEqual({ edits: [edit], elsewhere: true });
  });

  it('lists the fixes of an answer with the server’s own pick first', () => {
    const fixes = fixesOf(
      [
        { title: 'Ignore this', kind: 'quickfix', edit: { changes: { [here]: [edit] } } },
        { title: 'Add the import', kind: 'quickfix', isPreferred: true, edit: { changes: { [here]: [edit] } } },
        { title: 'Add it everywhere', kind: 'quickfix.all', edit: { changes: { 'file:///work/task/b.ts': [edit] } } },
        { title: 'Filled in later', kind: 'quickfix', data: 7 },
      ],
      isThisFile,
    );
    expect(fixes.map((fix) => fix.title)).toEqual([
      'Add the import',
      'Ignore this',
      'Add it everywhere',
      'Filled in later',
    ]);
    expect(fixes.map((fix) => fix.elsewhere)).toEqual([false, false, true, false]);
    expect(fixes[0]).toMatchObject({ preferred: true, edits: [edit] });
    expect(fixes[2]!.edits).toEqual([]);
    expect(fixes[3]!.edits).toBeNull();
  });

  it('leaves out what is not a fix the editor can carry out', () => {
    expect(fixesOf(null, isThisFile)).toEqual([]);
    expect(
      fixesOf(
        [
          { title: 'Organize imports', command: 'server.organize' },
          { title: 'Run it', kind: 'quickfix', command: { title: 'Run it', command: 'server.run' } },
          { title: 'Extract a function', kind: 'refactor.extract', edit: { changes: { [here]: [edit] } } },
          { title: 'Not now', kind: 'quickfix', disabled: { reason: 'no' }, edit: { changes: { [here]: [edit] } } },
          { title: 'Changes nothing', kind: 'quickfix', edit: { changes: {} } },
          { title: ' ', edit: { changes: { [here]: [edit] } } },
        ],
        isThisFile,
      ),
    ).toEqual([]);
  });
});

describe('pythonWords', () => {
  const venv: PythonUse = {
    environment: 'venv',
    interpreter: '/work/shop/venv/bin/python',
    version: '3.12.11',
    chosenBy: 'found',
    inProject: false,
    missing: null,
  };

  it('names the environment, and says where its interpreter is and who chose it', () => {
    expect(pythonWords(venv)).toEqual({
      short: 'venv',
      sentence: 'It uses the Python of venv, 3.12.11: /work/shop/venv/bin/python.',
    });
    expect(pythonWords({ ...venv, environment: '.venv', chosenBy: 'pyrightconfig.json', inProject: true })).toEqual({
      short: '.venv',
      sentence:
        'It uses the Python of .venv in the project’s folder, 3.12.11, as pyrightconfig.json says: /work/shop/venv/bin/python.',
    });
    expect(pythonWords({ ...venv, version: null }).sentence).toBe(
      'It uses the Python of venv: /work/shop/venv/bin/python.',
    );
  });

  it('says that without an environment the first Python on PATH is used, and what a config names in vain', () => {
    const plain = { ...venv, environment: null, version: null, chosenBy: 'path', interpreter: '/usr/bin/python3' };
    expect(pythonWords(plain)).toEqual({
      short: 'Python on PATH',
      sentence:
        'The project has no environment (.venv or venv), so it uses the first Python on PATH: /usr/bin/python3. Packages installed only in an environment are not known to it.',
    });
    expect(pythonWords({ ...plain, interpreter: null, missing: { file: 'pyproject.toml', name: 'env' } })).toEqual({
      short: 'no Python found',
      sentence:
        'The project has no environment (.venv or venv), and there is no Python on PATH. pyproject.toml names the environment env, which is not there.',
    });
  });
});
