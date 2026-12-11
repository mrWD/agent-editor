import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBackups,
  flushAll,
  layoutFrom,
  layoutToRestore,
  lineChanges,
  MAX_PLAIN_TABS,
  registerFlusher,
  restoreCase,
  tabsToOpen,
  versionToAsk,
  type FileCopy,
  type Put,
  type TextChange,
} from './unsaved';

/** What the old text becomes with the changes made to it, the way the editor applies them. */
function applied(text: string, changes: TextChange[]): string {
  let out = '';
  let at = 0;
  for (const change of changes) {
    expect(change.from).toBeGreaterThanOrEqual(at);
    out += text.slice(at, change.from) + change.insert;
    at = change.to;
  }
  return out + text.slice(at);
}

describe('the tabs that were left', () => {
  it('are read whatever shape they were kept in', () => {
    expect(
      layoutFrom({
        tabs: [{ path: 'a.py', anchor: 4, head: 9, top: 12 }, { path: 7 }, { path: 'b.py', anchor: -3, top: 'x' }],
        current: 'b.py',
        bottom: 'problems',
      }),
    ).toEqual({
      tabs: [
        { path: 'a.py', anchor: 4, head: 9, top: 12 },
        { path: 'b.py', anchor: 0, head: 0, top: 1 },
      ],
      current: 'b.py',
      bottom: 'problems',
    });
    // What the browser kept before the core did.
    expect(layoutFrom({ paths: ['a.py', 'b.py'], current: 'a.py' })).toEqual({
      tabs: [
        { path: 'a.py', anchor: 0, head: 0, top: 1 },
        { path: 'b.py', anchor: 0, head: 0, top: 1 },
      ],
      current: 'a.py',
      bottom: undefined,
    });
    expect(layoutFrom(null)).toEqual({ tabs: [], current: null, bottom: undefined });
    expect(layoutFrom({ tabs: 'no', bottom: 'elsewhere' })).toEqual({ tabs: [], current: null, bottom: undefined });
    // Every tab of the panel under the views may be the one in front.
    for (const bottom of ['terminal', 'run', 'tests', 'problems']) expect(layoutFrom({ bottom }).bottom).toBe(bottom);
  });

  it('come from the core, unless the browser noted a newer list; places come from the core all the same', () => {
    const fromCore = {
      tabs: [
        { path: 'a.py', anchor: 4, head: 4, top: 30 },
        { path: 'b.py', anchor: 1, head: 1, top: 1 },
      ],
      current: 'a.py',
      bottom: 'run',
      at: 2000,
    };
    expect(layoutToRestore(fromCore, { paths: ['a.py'], current: 'a.py', at: 1000 })).toEqual(fromCore);
    // What the browser kept before the core kept anything is older than whatever the core has.
    expect(layoutToRestore(fromCore, { paths: ['c.py'], current: 'c.py' })).toEqual(fromCore);
    // A tab opened right before a reload reached the browser and not yet the core.
    expect(layoutToRestore(fromCore, { paths: ['a.py', 'b.py', 'c.py'], current: 'c.py', at: 3000 })).toEqual({
      tabs: [
        { path: 'a.py', anchor: 4, head: 4, top: 30 },
        { path: 'b.py', anchor: 1, head: 1, top: 1 },
        { path: 'c.py', anchor: 0, head: 0, top: 1 },
      ],
      current: 'c.py',
      bottom: 'run',
      at: 3000,
    });
    expect(layoutToRestore(null, { paths: ['c.py'], current: 'c.py' }).tabs.map((tab) => tab.path)).toEqual(['c.py']);
    expect(layoutToRestore(null, null)).toEqual({ tabs: [], current: null, bottom: undefined });
  });

  it('come back in their order; every one with unsaved text does, also past the limit and without a tab', () => {
    const many = Array.from({ length: 20 }, (_, n) => ({ path: `f${n}.py`, anchor: 0, head: 0, top: 1 }));
    const layout = { tabs: many, current: null };
    const plain = tabsToOpen(layout, []);
    expect(plain).toHaveLength(MAX_PLAIN_TABS);
    expect(plain[0]).toBe('f0.py');

    const order = tabsToOpen(layout, ['f18.py', 'lost-tab.py', 'f1.py']);
    expect(order).toHaveLength(MAX_PLAIN_TABS + 3);
    expect(order.slice(0, 3)).toEqual(['f0.py', 'f1.py', 'f2.py']);
    expect(order.slice(-2)).toEqual(['f18.py', 'lost-tab.py']);
    // The same file twice is one tab.
    expect(tabsToOpen({ tabs: [many[0]!, many[0]!], current: null }, ['f0.py'])).toEqual(['f0.py']);
  });
});

describe('a copy against the file on disk', () => {
  const copy: Pick<FileCopy, 'text' | 'version' | 'keptOver'> = { text: 'mine', version: 'v1', keptOver: null };

  it('tells the four cases apart', () => {
    expect(restoreCase(copy, { text: 'mine', version: 'v2' })).toBe('clean');
    expect(restoreCase(copy, { text: 'theirs', version: 'v1' })).toBe('same');
    expect(restoreCase(copy, { text: 'theirs', version: 'v2' })).toBe('changed');
    expect(restoreCase(copy, null)).toBe('gone');
  });

  it('does not ask again about a version the user already chose to write over', () => {
    const kept = { text: 'mine', version: null, keptOver: { version: 'v2' } };
    expect(restoreCase(kept, { text: 'theirs', version: 'v2' })).toBe('same');
    expect(restoreCase(kept, { text: 'newer', version: 'v3' })).toBe('changed');
    expect(restoreCase({ ...kept, keptOver: { version: null } }, { text: 'theirs', version: 'v2' })).toBe('changed');
  });

  it('is saved, after a change on disk, only once the user has said whose version to keep', () => {
    expect(versionToAsk(copy)).toBe('v1');
    expect(versionToAsk({ version: null, keptOver: { version: 'v2' } })).toBe('v2');
    expect(versionToAsk({ version: null, keptOver: null })).toBe('not-the-version-on-disk');
  });
});

describe('the lines that differ', () => {
  const before = 'one\ntwo\nthree\nfour\nfive\nsix\n';

  it('are only those that do', () => {
    const after = 'one\nTWO\nthree\nfour\nfive\nsix and more\n';
    const changes = lineChanges(before, after);
    expect(changes).toEqual([
      { from: 4, to: 8, insert: 'TWO\n' },
      { from: 24, to: 28, insert: 'six and more\n' },
    ]);
    expect(applied(before, changes)).toBe(after);
  });

  it('cover lines added, taken away, at either end and without an ending', () => {
    const cases = [
      'zero\none\ntwo\nthree\nfour\nfive\nsix\n',
      'one\ntwo\nthree\nfour\nfive\nsix\nseven',
      'one\nfour\nfive\n',
      '',
      'something else entirely',
      before,
      'one\r\ntwo\r\nthree\n',
    ];
    for (const after of cases) expect(applied(before, lineChanges(before, after))).toBe(after);
    expect(applied('', lineChanges('', 'new file\n'))).toBe('new file\n');
    expect(lineChanges(before, before)).toEqual([]);
  });
});

describe('copies on their way to the core', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setUp(texts: Record<string, string | null | undefined>) {
    const sent: Put[] = [];
    const reports: Map<string | null, string | null>[] = [];
    let answer: () => Promise<{ problems: { path: string | null; message: string }[] }> = () =>
      Promise.resolve({ problems: [] });
    const backups = createBackups({
      send: (put) => {
        sent.push(put);
        return answer();
      },
      layout: () => ({ tabs: [], current: 'a.py' }),
      copy: (path) => {
        const text = texts[path];
        return text === undefined || text === null ? text : { path, text, version: 'v1', keptOver: null };
      },
      report: (outcome) => reports.push(outcome),
    });
    return { backups, sent, reports, answerWith: (next: typeof answer) => (answer = next) };
  }

  it('go a moment after typing stops', async () => {
    const { backups, sent } = setUp({ 'a.py': 'mine' });
    backups.touch('a.py');
    await vi.advanceTimersByTimeAsync(400);
    backups.touch('a.py');
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([{ files: [{ path: 'a.py', text: 'mine', version: 'v1', keptOver: null }], drop: [] }]);
    expect(backups.settled()).toBe(true);
  });

  it('go at least every two seconds while typing goes on', async () => {
    const { backups, sent } = setUp({ 'a.py': 'mine' });
    for (let ms = 0; ms < 3000; ms += 100) {
      backups.touch('a.py');
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(sent.length).toBe(1);
    expect(backups.settled()).toBe(false);
  });

  it('go at once when asked, with the tabs, and a saved file asks for its copy to be thrown away', async () => {
    const { backups, sent } = setUp({ 'a.py': 'mine', 'b.py': null, 'c.py': undefined });
    backups.touch('a.py');
    backups.touch('b.py');
    backups.touch('c.py');
    backups.moved();
    await backups.flush();
    expect(sent).toEqual([
      {
        layout: { tabs: [], current: 'a.py' },
        files: [{ path: 'a.py', text: 'mine', version: 'v1', keptOver: null }],
        drop: ['b.py'],
      },
    ]);
    // A file still being read is sent once it can be told.
    expect(backups.settled()).toBe(false);
  });

  it('say why one was not kept, and are sent again when the core did not answer', async () => {
    const { backups, sent, reports, answerWith } = setUp({ 'a.py': 'mine', 'b.py': 'more' });
    answerWith(() => Promise.resolve({ problems: [{ path: 'b.py', message: 'too large' }] }));
    backups.touch('a.py');
    backups.touch('b.py');
    await backups.flush();
    expect(reports.at(-1)).toEqual(
      new Map([
        ['a.py', null],
        ['b.py', 'too large'],
      ]),
    );

    answerWith(() => Promise.reject(new Error('The core is not connected')));
    backups.touch('a.py');
    await backups.flush();
    expect(reports.at(-1)).toEqual(new Map([['a.py', 'No copy could be kept: The core is not connected']]));
    expect(backups.settled()).toBe(false);

    answerWith(() => Promise.resolve({ problems: [] }));
    await backups.flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]!.files.map((file) => file.path)).toEqual(['a.py']);
    expect(backups.settled()).toBe(true);
  });

  it('stop being sent once the view is gone', async () => {
    const { backups, sent } = setUp({ 'a.py': 'mine' });
    backups.touch('a.py');
    backups.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(0);
  });
});

describe('before the window goes', () => {
  it('every task on screen sends what it has', async () => {
    const done: string[] = [];
    const stopA = registerFlusher('a', () => Promise.resolve().then(() => void done.push('a')));
    const stopB = registerFlusher('b', () => Promise.reject(new Error('lost')));
    await flushAll();
    expect(done).toEqual(['a']);
    stopA();
    stopB();
    await flushAll();
    expect(done).toEqual(['a']);
  });
});
