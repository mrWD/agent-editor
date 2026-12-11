import { describe, expect, it } from 'vitest';
import { readTrees, withTree } from './treeOpen';

describe('readTrees', () => {
  it('reads the open folders of each task', () => {
    expect(readTrees('{"a":["app","app/api"],"b":["src"]}')).toEqual({ a: ['app', 'app/api'], b: ['src'] });
  });

  it('takes what is damaged or of another shape for nothing kept', () => {
    for (const text of [null, '', 'not json', '[]', '"text"', '7']) expect(readTrees(text)).toEqual({});
    expect(readTrees('{"a":"app","b":["src",3,null]}')).toEqual({ b: ['src'] });
  });
});

describe('withTree', () => {
  it('puts the folders of a task in, and that task last', () => {
    const trees = withTree({ a: ['app'], b: ['src'] }, 'a', ['app', 'app/api']);
    expect(trees).toEqual({ b: ['src'], a: ['app', 'app/api'] });
    expect(Object.keys(trees)).toEqual(['b', 'a']);
  });

  it('takes a task out when no folder of it is open', () => {
    expect(withTree({ a: ['app'], b: ['src'] }, 'a', [])).toEqual({ b: ['src'] });
  });

  it('lets the task looked at longest ago give way when there are too many', () => {
    let trees: Record<string, string[]> = {};
    for (let n = 1; n <= 85; n++) trees = withTree(trees, `task-${n}`, ['src']);
    expect(Object.keys(trees)).toHaveLength(80);
    expect(Object.keys(trees)[0]).toBe('task-6');
    expect(Object.keys(trees).at(-1)).toBe('task-85');
  });
});
