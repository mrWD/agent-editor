import { describe, expect, it, vi } from 'vitest';

vi.mock('./client', () => ({ core: { onEvent: () => () => {}, request: () => Promise.resolve(null) } }));

const { newestOnly } = await import('./gitstate');

/** A read whose answers are given by hand, in any order. */
function reads() {
  const waiting: { resolve: (answer: string) => void; reject: (error: unknown) => void }[] = [];
  const read = () => new Promise<string>((resolve, reject) => waiting.push({ resolve, reject }));
  return { read, waiting };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a read asked for again before it is done', () => {
  it('whoever asked first waits for the newest answer, and only that one is taken', async () => {
    const { read, waiting } = reads();
    const taken: string[] = [];
    const { ask } = newestOnly(
      read,
      (answer) => taken.push(answer),
      () => taken.push('failed'),
    );
    let firstDone = false;
    const first = ask().then(() => (firstDone = true));
    const second = ask();
    // The older read comes back: its answer is not taken, and its asker is still waiting.
    waiting[0]!.resolve('old');
    await tick();
    expect([taken, firstDone]).toEqual([[], false]);
    waiting[1]!.resolve('new');
    await Promise.all([first, second]);
    expect(taken).toEqual(['new']);
  });

  it('the newest answer is taken also when it comes back first', async () => {
    const { read, waiting } = reads();
    const taken: string[] = [];
    const { ask } = newestOnly(
      read,
      (answer) => taken.push(answer),
      () => taken.push('failed'),
    );
    const both = [ask(), ask()];
    waiting[1]!.resolve('new');
    waiting[0]!.resolve('old');
    await Promise.all(both);
    expect(taken).toEqual(['new']);
  });

  it('three in a row: all wait for the third', async () => {
    const { read, waiting } = reads();
    const taken: string[] = [];
    const { ask } = newestOnly(
      read,
      (answer) => taken.push(answer),
      () => taken.push('failed'),
    );
    const done: number[] = [];
    const all = [1, 2, 3].map((n) => ask().then(() => done.push(n)));
    waiting[0]!.resolve('one');
    waiting[1]!.resolve('two');
    await tick();
    expect(done).toEqual([]);
    waiting[2]!.resolve('three');
    await Promise.all(all);
    expect(taken).toEqual(['three']);
  });

  it('a failed read is told when it is the newest, and never rejects', async () => {
    const { read, waiting } = reads();
    const taken: string[] = [];
    const { ask } = newestOnly(
      read,
      (answer) => taken.push(answer),
      (error) => taken.push(`failed: ${String(error)}`),
    );
    const first = ask();
    const second = ask();
    waiting[0]!.reject('old trouble');
    waiting[1]!.reject('no git');
    await Promise.all([first, second]);
    expect(taken).toEqual(['failed: no git']);
  });

  it('a read that is skipped ends without being taken and without waiting for anything', async () => {
    const { read, waiting } = reads();
    const taken: string[] = [];
    const { ask, skip } = newestOnly(
      read,
      (answer) => taken.push(answer),
      () => taken.push('failed'),
    );
    const asked = ask();
    skip();
    waiting[0]!.resolve('late');
    await asked;
    expect(taken).toEqual([]);
    // The next one is taken as usual.
    const next = ask();
    waiting[1]!.resolve('fresh');
    await next;
    expect(taken).toEqual(['fresh']);
  });
});
